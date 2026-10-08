import { createHash, randomUUID } from 'node:crypto'
import type { Usage } from '@gouda/protocol/domain.ts'
import { openDatabase, type Database, type Row } from '@gouda/server/db.ts'
import type { JsonValue, LoadedWorkflow, WorkflowDef, WorkflowPosture, WorkflowRun, WorkflowRunDetail, WorkflowRunStatus, WorkflowRunTrigger, WorkflowStep, WorkflowStepStatus, WorkflowValue } from '../contract.ts'

// Append-only. The rows are the checkpoint: a run is whatever these two tables say it is.
const MIGRATIONS = [
  `CREATE TABLE workflow_runs (
    id TEXT PRIMARY KEY,
    worktree_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    posture TEXT NOT NULL,
    def_json TEXT NOT NULL,
    inputs_json TEXT NOT NULL,
    deadline_at INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX workflow_runs_worktree ON workflow_runs(worktree_id, created_at);
  CREATE INDEX workflow_runs_status ON workflow_runs(status);
  CREATE TABLE workflow_steps (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    step_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    inputs_json TEXT,
    result_json TEXT,
    structured_json TEXT,
    session_id TEXT,
    iteration INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX workflow_steps_run ON workflow_steps(run_id, step_id);`,
  `ALTER TABLE workflow_runs ADD COLUMN outputs_json TEXT;`,
  `ALTER TABLE workflow_runs ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workflow_runs ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workflow_runs ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workflow_runs ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE workflow_runs ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workflow_steps ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workflow_steps ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workflow_steps ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workflow_steps ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE workflow_steps ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE workflow_runs ADD COLUMN trigger_json TEXT;`,
  // A turn is reserved before Claude is asked and settled with what it spent once it ends. `step_id` is the
  // definition's. `retired_at` marks the turns of a step's earlier attempts, which its own budget no longer counts.
  `CREATE TABLE workflow_turns (
    id TEXT PRIMARY KEY,
    root_run_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    turns INTEGER NOT NULL DEFAULT 0,
    reserved_at INTEGER NOT NULL,
    settled_at INTEGER,
    retired_at INTEGER
  );
  CREATE INDEX workflow_turns_root ON workflow_turns(root_run_id);
  CREATE INDEX workflow_turns_run ON workflow_turns(run_id, step_id);`,
  `ALTER TABLE workflow_runs ADD COLUMN parent_run_id TEXT;
  ALTER TABLE workflow_runs ADD COLUMN parent_step_id TEXT;
  ALTER TABLE workflow_runs ADD COLUMN root_run_id TEXT;
  ALTER TABLE workflow_runs ADD COLUMN invocation_key TEXT;
  ALTER TABLE workflow_runs ADD COLUMN graph_json TEXT;
  UPDATE workflow_runs SET root_run_id = id;
  CREATE INDEX workflow_runs_parent ON workflow_runs(parent_run_id);
  CREATE TABLE workflow_dispatches (
    caller_key TEXT PRIMARY KEY,
    root_run_id TEXT NOT NULL,
    parent_run_id TEXT NOT NULL,
    parent_step_id TEXT NOT NULL,
    item_key TEXT,
    fingerprint TEXT NOT NULL,
    child_run_id TEXT NOT NULL,
    worktree_id TEXT,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX workflow_dispatches_parent ON workflow_dispatches(parent_run_id, parent_step_id);
  CREATE UNIQUE INDEX workflow_dispatches_child ON workflow_dispatches(child_run_id);`,
  `ALTER TABLE workflow_steps ADD COLUMN worktree_id TEXT;`,
  `ALTER TABLE workflow_dispatches ADD COLUMN error TEXT;`,
  // A step run again from scratch retires its dispatches, and its next ones take the next attempt.
  `ALTER TABLE workflow_dispatches ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE workflow_dispatches ADD COLUMN retired_at INTEGER;`,
]

/** The workflows a root run's tree can start, frozen when it started, by id. */
export type WorkflowGraph = Record<string, LoadedWorkflow>

/** A run with what it froze when it started, and where it sits in its tree, without its steps. */
export type RunRecord = Omit<WorkflowRunDetail, 'steps' | 'parent' | 'children' | 'worktrees'> & {
  parentRunId: string | null
  parentStepId: string | null
  /** The top of the tree. A run nothing started is its own root. */
  rootRunId: string
  /** The dispatch that started a child run. */
  invocationKey: string | null
  /** A root run's frozen tree; null on a child, which reads its root's. */
  graph: WorkflowGraph | null
}

/** The run and step a child run is started by, and the dispatch it answers. */
export type RunParent = { runId: string; stepId: string; rootRunId: string; invocationKey: string }

export type NewRun = {
  /** Chosen ahead by a dispatch, so starting the same child twice finds the first. */
  id?: string
  /** The run's name, when it isn't the workflow's: a For-each item's title. */
  name?: string
  worktreeId: string
  workflowId: string
  def: WorkflowDef
  inputs: Record<string, WorkflowValue>
  deadlineAt: number | null
  parent?: RunParent
  graph?: WorkflowGraph
  trigger?: WorkflowRunTrigger
}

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

/** `<run>:<step>:<attempt>:single`, or `<run>:<step>:<attempt>:item:<hash of key>` for a For-each item. */
export const callerKey = (runId: string, stepId: string, attempt: number, itemKey: string | null): string =>
  `${runId}:${stepId}:${attempt}:${itemKey == null ? 'single' : `item:${createHash('sha256').update(itemKey).digest('hex').slice(0, 16)}`}`

/** Where a turn's spend lands: the run at the top of its tree, its run, and its step by definition id. */
export type TurnOwner = { rootRunId: string; runId: string; stepId: string }

export type RunPatch = Partial<Pick<RunRecord, 'status' | 'def' | 'outputs' | 'deadlineAt' | 'error'>>
export type StepPatch = Partial<Pick<WorkflowStep, 'status' | 'inputs' | 'result' | 'structured' | 'sessionId' | 'iteration' | 'error' | 'worktreeId'>>

const json = (text: unknown): unknown => (typeof text === 'string' ? JSON.parse(text) : null)
// A patch leaves out the fields it doesn't set, so a null here clears the column.
const encode = (value: unknown): string | null => (value === undefined || value === null ? null : JSON.stringify(value))

const toUsage = (row: Row): Usage => ({
  inputTokens: row.input_tokens as number,
  cacheReadTokens: row.cache_read_tokens as number,
  outputTokens: row.output_tokens as number,
  costUsd: row.cost_usd as number,
  turns: row.turns as number,
})

const toRun = (row: Row): RunRecord => ({
  id: row.id as string,
  worktreeId: row.worktree_id as string,
  workflowId: row.workflow_id as string,
  name: row.name as string,
  status: row.status as WorkflowRunStatus,
  posture: row.posture as WorkflowPosture,
  ...(row.trigger_json ? { trigger: json(row.trigger_json) as WorkflowRunTrigger } : {}),
  def: json(row.def_json) as WorkflowDef,
  inputs: json(row.inputs_json) as Record<string, WorkflowValue>,
  outputs: json(row.outputs_json) as Record<string, JsonValue> | null,
  deadlineAt: (row.deadline_at as number | null) ?? null,
  error: (row.error as string | null) ?? null,
  usage: toUsage(row),
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
  parentRunId: (row.parent_run_id as string | null) ?? null,
  parentStepId: (row.parent_step_id as string | null) ?? null,
  rootRunId: (row.root_run_id as string | null) ?? (row.id as string),
  invocationKey: (row.invocation_key as string | null) ?? null,
  graph: json(row.graph_json) as WorkflowGraph | null,
})

/** A run as its detail shows it: of where it sits in its tree, only a child run's root. */
export const runShown = ({ parentRunId, parentStepId: _step, rootRunId, invocationKey: _key, graph: _graph, ...run }: RunRecord) =>
  ({ ...run, ...(parentRunId ? { rootRunId } : {}) })

export const runSummary = (record: RunRecord): WorkflowRun => {
  const { def: _def, inputs: _inputs, outputs: _outputs, deadlineAt: _deadline, ...run } = runShown(record)
  return run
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

const toStep = (row: Row): WorkflowStep => ({
  id: row.id as string,
  runId: row.run_id as string,
  idx: row.idx as number,
  stepId: row.step_id as string,
  name: row.name as string,
  kind: row.kind as string,
  status: row.status as WorkflowStepStatus,
  inputs: json(row.inputs_json),
  result: json(row.result_json),
  structured: json(row.structured_json),
  sessionId: (row.session_id as string | null) ?? null,
  iteration: row.iteration as number,
  error: (row.error as string | null) ?? null,
  usage: toUsage(row),
  ...(row.worktree_id ? { worktreeId: row.worktree_id as string } : {}),
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
})

const RUN_COLUMNS: Record<keyof RunPatch, [string, (value: unknown) => unknown]> = {
  status: ['status', (value) => value],
  def: ['def_json', encode],
  outputs: ['outputs_json', encode],
  deadlineAt: ['deadline_at', (value) => value ?? null],
  error: ['error', (value) => value ?? null],
}

const STEP_COLUMNS: Record<keyof StepPatch, [string, (value: unknown) => unknown]> = {
  status: ['status', (value) => value],
  inputs: ['inputs_json', encode],
  result: ['result_json', encode],
  structured: ['structured_json', encode],
  sessionId: ['session_id', (value) => value ?? null],
  iteration: ['iteration', (value) => value],
  error: ['error', (value) => value ?? null],
  worktreeId: ['worktree_id', (value) => value ?? null],
}

export type DispatchPatch = Partial<Pick<Dispatch, 'state' | 'worktreeId' | 'error'>>

const DISPATCH_COLUMNS: Record<keyof DispatchPatch, [string, (value: unknown) => unknown]> = {
  state: ['state', (value) => value],
  worktreeId: ['worktree_id', (value) => value ?? null],
  error: ['error', (value) => value ?? null],
}

/** Why a dispatch whose child run went with its worktree is dead. */
export const CHILD_DELETED = 'The child run’s worktree was deleted.'

// A terminal dispatch whose child run isn't there, as a WHERE clause on `d`.
const DEAD = "d.state = 'terminal' AND NOT EXISTS (SELECT 1 FROM workflow_runs r WHERE r.id = d.child_run_id)"

function assignments<P extends object>(patch: P, columns: Record<keyof P, [string, (value: unknown) => unknown]>) {
  const entries = Object.entries(patch).filter(([key, value]) => value !== undefined && key in columns) as [keyof P, unknown][]
  return {
    sql: [...entries.map(([key]) => `${columns[key][0]} = ?`), 'updated_at = ?'].join(', '),
    params: [...entries.map(([key, value]) => columns[key][1](value)), Date.now()] as (string | number | null)[],
  }
}

/** The workflows plugin's own SQLite file. */
export class WorkflowStore {
  readonly #db: Database

  constructor(dataDir: string) {
    this.#db = openDatabase(dataDir, 'workflows.sqlite', MIGRATIONS)
  }

  close(): void {
    this.#db.close()
  }

  /** A new run and a pending row for each of its steps, written together so a run is never seen without its steps. */
  createRun(run: NewRun): string {
    const id = run.id ?? randomUUID()
    const now = Date.now()
    this.#db.transaction(() => {
      this.#db.run(
        `INSERT INTO workflow_runs (id, worktree_id, workflow_id, name, status, posture, def_json, inputs_json, deadline_at, trigger_json,
           parent_run_id, parent_step_id, root_run_id, invocation_key, graph_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, run.worktreeId, run.workflowId, run.name ?? run.def.name, run.def.posture ?? 'gated', JSON.stringify(run.def), JSON.stringify(run.inputs), run.deadlineAt, encode(run.trigger),
        run.parent?.runId ?? null, run.parent?.stepId ?? null, run.parent?.rootRunId ?? id, run.parent?.invocationKey ?? null, encode(run.graph), now, now,
      )
      run.def.steps.forEach((step, idx) => {
        this.#db.run(
          `INSERT INTO workflow_steps (id, run_id, idx, step_id, name, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          randomUUID(), id, idx, step.id, step.name, step.kind, now, now,
        )
      })
    })
    return id
  }

  run(id: string): RunRecord | undefined {
    const row = this.#db.get('SELECT * FROM workflow_runs WHERE id = ?', id)
    return row ? toRun(row) : undefined
  }

  /** Runs in any of these statuses, oldest first. */
  runsIn(statuses: readonly WorkflowRunStatus[]): RunRecord[] {
    return this.#db.all(`SELECT * FROM workflow_runs WHERE status IN (${statuses.map(() => '?').join(', ')}) ORDER BY created_at`, ...statuses).map(toRun)
  }

  /** A worktree's runs, newest first. */
  runs(worktreeId: string): WorkflowRun[] {
    return this.#db.all('SELECT * FROM workflow_runs WHERE worktree_id = ? ORDER BY created_at DESC, rowid DESC', worktreeId).map((row) => runSummary(toRun(row)))
  }

  /** The newest runs across every worktree. */
  recent(limit: number): WorkflowRun[] {
    return this.#db.all('SELECT * FROM workflow_runs ORDER BY created_at DESC, rowid DESC LIMIT ?', limit).map((row) => runSummary(toRun(row)))
  }

  /** The worktrees that have at least one run. */
  worktreesWithRuns(): string[] {
    return this.#db.all<{ worktree_id: string }>('SELECT DISTINCT worktree_id FROM workflow_runs').map((row) => row.worktree_id)
  }

  steps(runId: string): WorkflowStep[] {
    return this.#db.all('SELECT * FROM workflow_steps WHERE run_id = ? ORDER BY idx', runId).map(toStep)
  }

  step(id: string): WorkflowStep | undefined {
    const row = this.#db.get('SELECT * FROM workflow_steps WHERE id = ?', id)
    return row ? toStep(row) : undefined
  }

  /** The runs a run's steps started, oldest first. */
  childRuns(parentRunId: string): RunRecord[] {
    return this.#db.all('SELECT * FROM workflow_runs WHERE parent_run_id = ? ORDER BY created_at, rowid', parentRunId).map(toRun)
  }

  /**
   * Removes a worktree's runs, their steps, their turns and the dispatches they made. A run that a run
   * elsewhere started leaves its dispatch dead, and what its turns spent moves to the nearest run above
   * that stays, so the tree's budgets still hold it.
   */
  deleteRuns(worktreeId: string): void {
    this.#db.transaction(() => {
      const doomed = new Map(this.#db.all<{ id: string; parent_run_id: string | null; parent_step_id: string | null }>(
        'SELECT id, parent_run_id, parent_step_id FROM workflow_runs WHERE worktree_id = ?', worktreeId,
      ).map((row) => [row.id, row]))
      for (const run of doomed.values()) {
        let at = run
        while (at.parent_run_id && doomed.has(at.parent_run_id)) at = doomed.get(at.parent_run_id)!
        if (at.parent_run_id) this.#db.run('UPDATE workflow_turns SET run_id = ?, step_id = ? WHERE run_id = ?', at.parent_run_id, at.parent_step_id, run.id)
      }
      this.#db.run(
        "UPDATE workflow_dispatches SET state = 'terminal', error = ?, updated_at = ? WHERE child_run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)",
        CHILD_DELETED, Date.now(), worktreeId,
      )
      this.#db.run('DELETE FROM workflow_dispatches WHERE parent_run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)', worktreeId)
      this.#db.run('DELETE FROM workflow_turns WHERE run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)', worktreeId)
      this.#db.run('DELETE FROM workflow_steps WHERE run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)', worktreeId)
      this.#db.run('DELETE FROM workflow_runs WHERE worktree_id = ?', worktreeId)
    })
  }

  /**
   * The step's dispatches for these children, all together, in order: for each, the step's current one
   * for its item when its fingerprint matches, else a new one, reserved, on the item's next attempt. A
   * dead one is reserved again, as a new one is. Null, with nothing reserved, when the new ones would take
   * their root's tree past `limit` dispatches, of which a dead one isn't one. Throws when the step's
   * current dispatch for an item asked for different work.
   */
  reserveDispatches(dispatches: readonly NewDispatch[], limit: number): Dispatch[] | null {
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
  retireDispatches(parentRunId: string, parentStepId: string): void {
    this.#db.run('UPDATE workflow_dispatches SET retired_at = ? WHERE parent_run_id = ? AND parent_step_id = ? AND retired_at IS NULL', Date.now(), parentRunId, parentStepId)
  }

  updateDispatch(callerKey: string, patch: DispatchPatch): void {
    const { sql, params } = assignments(patch, DISPATCH_COLUMNS)
    this.#db.run(`UPDATE workflow_dispatches SET ${sql} WHERE caller_key = ?`, ...params, callerKey)
  }

  /** A run's current dispatches, or one step's, oldest first. */
  dispatches(parentRunId: string, parentStepId?: string): Dispatch[] {
    return (parentStepId == null
      ? this.#db.all('SELECT * FROM workflow_dispatches WHERE parent_run_id = ? AND retired_at IS NULL ORDER BY created_at, rowid', parentRunId)
      : this.#db.all('SELECT * FROM workflow_dispatches WHERE parent_run_id = ? AND parent_step_id = ? AND retired_at IS NULL ORDER BY created_at, rowid', parentRunId, parentStepId)
    ).map(toDispatch)
  }

  /** The dispatch that started a child run. */
  dispatchOf(childRunId: string): Dispatch | undefined {
    const row = this.#db.get('SELECT * FROM workflow_dispatches WHERE child_run_id = ?', childRunId)
    return row ? toDispatch(row) : undefined
  }

  updateRun(id: string, patch: RunPatch): void {
    const { sql, params } = assignments(patch, RUN_COLUMNS)
    this.#db.run(`UPDATE workflow_runs SET ${sql} WHERE id = ?`, ...params, id)
  }

  reserveTurn(owner: TurnOwner): string {
    const id = randomUUID()
    this.#db.run('INSERT INTO workflow_turns (id, root_run_id, run_id, step_id, reserved_at) VALUES (?, ?, ?, ?, ?)', id, owner.rootRunId, owner.runId, owner.stepId, Date.now())
    return id
  }

  /**
   * Records what a reserved turn spent, and adds it to its step and run together, then to each run above
   * and the step there that started the run below.
   */
  settleTurn(turnId: string, usage: Usage): void {
    this.#db.transaction(() => {
      if (!this.#db.get('SELECT 1 FROM workflow_turns WHERE id = ? AND settled_at IS NULL', turnId)) return
      this.#db.run('UPDATE workflow_turns SET settled_at = ? WHERE id = ?', Date.now(), turnId)
      this.#addToTurn(turnId, usage)
    })
  }

  /** Adds what a turn turns out to have spent once it has ended, wherever settling it added. */
  amendTurn(turnId: string, usage: Partial<Usage>): void {
    this.#db.transaction(() => this.#addToTurn(turnId, usage))
  }

  #addToTurn(turnId: string, usage: Partial<Usage>): void {
    const params = [usage.inputTokens ?? 0, usage.cacheReadTokens ?? 0, usage.outputTokens ?? 0, usage.costUsd ?? 0, usage.turns ?? 0]
    const add = 'input_tokens = input_tokens + ?, cache_read_tokens = cache_read_tokens + ?, output_tokens = output_tokens + ?, cost_usd = cost_usd + ?, turns = turns + ?'
    let at = this.#db.get<{ run_id: string; step_id: string }>('SELECT run_id, step_id FROM workflow_turns WHERE id = ?', turnId)
    if (!at) return
    this.#db.run(`UPDATE workflow_turns SET ${add} WHERE id = ?`, ...params, turnId)
    while (at) {
      this.#db.run(`UPDATE workflow_runs SET ${add} WHERE id = ?`, ...params, at.run_id)
      this.#db.run(`UPDATE workflow_steps SET ${add} WHERE run_id = ? AND step_id = ?`, ...params, at.run_id, at.step_id)
      at = this.#db.get<{ run_id: string; step_id: string }>(
        'SELECT parent_run_id AS run_id, parent_step_id AS step_id FROM workflow_runs WHERE id = ? AND parent_run_id IS NOT NULL', at.run_id,
      )
    }
  }

  /** Forgets a reserved turn that never settled. */
  releaseTurn(turnId: string): void {
    this.#db.run('DELETE FROM workflow_turns WHERE id = ? AND settled_at IS NULL', turnId)
  }

  /** Forgets every reserved turn that never settled whose step isn't running, which no turn will settle now. */
  releaseStaleTurns(): void {
    this.#db.run(
      `DELETE FROM workflow_turns WHERE settled_at IS NULL AND NOT EXISTS
        (SELECT 1 FROM workflow_steps s WHERE s.run_id = workflow_turns.run_id AND s.step_id = workflow_turns.step_id AND s.status = 'running')`,
    )
  }

  /** Sets a step's turns so far apart from its next attempt's. */
  retireTurns(runId: string, stepId: string): void {
    this.#db.run('UPDATE workflow_turns SET retired_at = ? WHERE run_id = ? AND step_id = ? AND retired_at IS NULL', Date.now(), runId, stepId)
  }

  /**
   * What the turns of a run and every run below it have spent, or with `stepId`, what that step's current
   * attempt has. A turn still running counts as one turn that has spent nothing yet.
   */
  spent(runId: string, stepId?: string): Usage {
    const sums = `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COALESCE(SUM(CASE WHEN settled_at IS NULL THEN 1 ELSE turns END), 0) AS turns
       FROM workflow_turns`
    const row = stepId === undefined
      ? this.#db.get(
        `WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT r.id FROM workflow_runs r JOIN tree ON r.parent_run_id = tree.id)
         ${sums} WHERE run_id IN (SELECT id FROM tree)`,
        runId,
      )
      : this.#db.get(`${sums} WHERE run_id = ? AND step_id = ? AND retired_at IS NULL`, runId, stepId)
    return toUsage(row!)
  }

  /** Writes the patch, only while the step's status is `expected` when one is given. Says whether it wrote. */
  updateStep(id: string, patch: StepPatch, expected?: WorkflowStepStatus): boolean {
    const { sql, params } = assignments(patch, STEP_COLUMNS)
    return this.#db.transaction(() => {
      const before = this.#db.get<{ status: string }>('SELECT status FROM workflow_steps WHERE id = ?', id)
      if (!before || (expected != null && before.status !== expected)) return false
      this.#db.run(`UPDATE workflow_steps SET ${sql} WHERE id = ?`, ...params, id)
      return true
    })
  }
}
