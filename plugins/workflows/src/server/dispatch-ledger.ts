import { createHash } from 'node:crypto'
import type { Database, Row } from '@gouda/server/db.ts'
import { assignments, type Columns } from './sql.ts'

/**
 * How far starting a child run has got. Each state is written before the next effect, so a restart picks up where it was.
 * A terminal dispatch with no child run is dead: its worktree couldn't be made, or was deleted with the run, and `error` says which.
 */
export type DispatchState = 'reserved' | 'worktree-ready' | 'run-started' | 'terminal'

/**
 * One child run a step asked for, on one attempt of the step, named by its caller key. The fingerprint
 * covers what the child was asked to do.
 */
export type Dispatch = {
  callerKey: string
  rootRunId: string
  parentRunId: string
  parentStepId: string
  itemKey: string | null
  attempt: number
  fingerprint: string
  childRunId: string
  worktreeId: string | null
  state: DispatchState
  error: string | null
  createdAt: number
  updatedAt: number
}

export type NewDispatch = Omit<Dispatch, 'callerKey' | 'attempt' | 'worktreeId' | 'state' | 'error' | 'createdAt' | 'updatedAt'>

export type DispatchPatch = Partial<Pick<Dispatch, 'state' | 'worktreeId' | 'error'>>

/** `<run>:<step>:<attempt>:single`, or `<run>:<step>:<attempt>:item:<hash of key>` for a For-each item. */
export const callerKey = (runId: string, stepId: string, attempt: number, itemKey: string | null): string =>
  `${runId}:${stepId}:${attempt}:${itemKey == null ? 'single' : `item:${createHash('sha256').update(itemKey).digest('hex').slice(0, 16)}`}`

/** Why a dispatch whose child run went with its worktree is dead. */
export const CHILD_DELETED = 'The child run’s worktree was deleted.'

// A terminal dispatch whose child run isn't there, as a WHERE clause on `d`.
const DEAD = "d.state = 'terminal' AND NOT EXISTS (SELECT 1 FROM workflow_runs r WHERE r.id = d.child_run_id)"

const COLUMNS: Columns<DispatchPatch> = {
  state: ['state', (value) => value],
  worktreeId: ['worktree_id', (value) => value ?? null],
  error: ['error', (value) => value ?? null],
}

const toDispatch = (row: Row): Dispatch => ({
  callerKey: row.caller_key as string,
  rootRunId: row.root_run_id as string,
  parentRunId: row.parent_run_id as string,
  parentStepId: row.parent_step_id as string,
  itemKey: (row.item_key as string | null) ?? null,
  attempt: row.attempt as number,
  fingerprint: row.fingerprint as string,
  childRunId: row.child_run_id as string,
  worktreeId: (row.worktree_id as string | null) ?? null,
  state: row.state as DispatchState,
  error: (row.error as string | null) ?? null,
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
})

/** The child runs steps asked for, and how far starting each has got. Shares the store's database. */
export class DispatchLedger {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  /**
   * The step's dispatches for these children, all together, in order: for each, the step's current one
   * for its item when its fingerprint matches, else a new one, reserved, on the item's next attempt. A
   * dead one is reserved again, as a new one is. Null, with nothing reserved, when the new ones would take
   * their root's tree past `limit` dispatches, of which a dead one isn't one. Throws when the step's
   * current dispatch for an item asked for different work.
   */
  reserve(dispatches: readonly NewDispatch[], limit: number): Dispatch[] | null {
    return this.#db.transaction(() => {
      const current = dispatches.map((dispatch) => {
        const row = this.#db.get(
          `SELECT d.*, (${DEAD}) AS dead FROM workflow_dispatches d WHERE parent_run_id = ? AND parent_step_id = ? AND item_key IS ? AND retired_at IS NULL`,
          dispatch.parentRunId, dispatch.parentStepId, dispatch.itemKey,
        )
        if (!row) return undefined
        const found = toDispatch(row)
        if (found.fingerprint !== dispatch.fingerprint) throw new Error('This step already started a child run with different inputs.')
        return { found, dead: Boolean(row.dead) }
      })
      const fresh = current.filter((entry) => !entry || entry.dead).length
      if (!fresh) return current.map((entry) => entry!.found)
      const taken = this.#db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM workflow_dispatches d WHERE root_run_id = ? AND NOT (${DEAD})`, dispatches[0]!.rootRunId)!.count
      if (taken + fresh > limit) return null
      const now = Date.now()
      return dispatches.map((dispatch, index) => {
        const entry = current[index]
        if (entry && !entry.dead) return entry.found
        let key
        if (entry) {
          key = entry.found.callerKey
          this.#db.run("UPDATE workflow_dispatches SET state = 'reserved', worktree_id = NULL, error = NULL, updated_at = ? WHERE caller_key = ?", now, key)
        } else {
          const attempt = 1 + this.#db.get<{ attempt: number }>(
            'SELECT COALESCE(MAX(attempt), 0) AS attempt FROM workflow_dispatches WHERE parent_run_id = ? AND parent_step_id = ? AND item_key IS ?',
            dispatch.parentRunId, dispatch.parentStepId, dispatch.itemKey,
          )!.attempt
          key = callerKey(dispatch.parentRunId, dispatch.parentStepId, attempt, dispatch.itemKey)
          this.#db.run(
            `INSERT INTO workflow_dispatches (caller_key, root_run_id, parent_run_id, parent_step_id, item_key, attempt, fingerprint, child_run_id, state, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
            key, dispatch.rootRunId, dispatch.parentRunId, dispatch.parentStepId, dispatch.itemKey, attempt, dispatch.fingerprint, dispatch.childRunId, now, now,
          )
        }
        return toDispatch(this.#db.get('SELECT * FROM workflow_dispatches WHERE caller_key = ?', key)!)
      })
    })
  }

  /** Sets a step's dispatches apart from those its next attempt makes. Their child runs stay, and still count against the tree's. */
  retire(parentRunId: string, parentStepId: string): void {
    this.#db.run('UPDATE workflow_dispatches SET retired_at = ? WHERE parent_run_id = ? AND parent_step_id = ? AND retired_at IS NULL', Date.now(), parentRunId, parentStepId)
  }

  update(callerKey: string, patch: DispatchPatch): void {
    const { sql, params } = assignments(patch, COLUMNS)
    this.#db.run(`UPDATE workflow_dispatches SET ${sql} WHERE caller_key = ?`, ...params, callerKey)
  }

  /** A run's current dispatches, or one step's, oldest first. */
  list(parentRunId: string, parentStepId?: string): Dispatch[] {
    return (parentStepId == null
      ? this.#db.all('SELECT * FROM workflow_dispatches WHERE parent_run_id = ? AND retired_at IS NULL ORDER BY created_at, rowid', parentRunId)
      : this.#db.all('SELECT * FROM workflow_dispatches WHERE parent_run_id = ? AND parent_step_id = ? AND retired_at IS NULL ORDER BY created_at, rowid', parentRunId, parentStepId)
    ).map(toDispatch)
  }

  /** The dispatch that started a child run. */
  of(childRunId: string): Dispatch | undefined {
    const row = this.#db.get('SELECT * FROM workflow_dispatches WHERE child_run_id = ?', childRunId)
    return row ? toDispatch(row) : undefined
  }

  /**
   * Leaves dead the dispatches of a worktree's runs that runs elsewhere started, and forgets the ones its
   * runs made. Runs inside the store's deletion of those runs, before the runs go.
   */
  dropRuns(worktreeId: string): void {
    this.#db.run(
      "UPDATE workflow_dispatches SET state = 'terminal', error = ?, updated_at = ? WHERE child_run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)",
      CHILD_DELETED, Date.now(), worktreeId,
    )
    this.#db.run('DELETE FROM workflow_dispatches WHERE parent_run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)', worktreeId)
  }
}
