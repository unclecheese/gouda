import { randomUUID } from 'node:crypto'
import type { Usage } from '@gouda/protocol/domain.ts'
import type { Database } from '@gouda/server/db.ts'
import { ANCESTORS, DESCENDANTS, toUsage } from './sql.ts'

/** Where a turn's spend lands: the run at the top of its tree, its run, and its step by definition id. */
export type TurnOwner = { rootRunId: string; runId: string; stepId: string }

const ADD = 'input_tokens = input_tokens + ?, cache_read_tokens = cache_read_tokens + ?, output_tokens = output_tokens + ?, cost_usd = ROUND(cost_usd + ?, 6), turns = turns + ?'

const SUMS = `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
    COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(cost_usd), 0) AS cost_usd,
    COALESCE(SUM(CASE WHEN settled_at IS NULL THEN 1 ELSE turns END), 0) AS turns
  FROM workflow_turns`

/** The Claude turns steps take, reserved before each starts and settled with what it spent. Shares the store's database. */
export class TurnLedger {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  reserve(owner: TurnOwner): string {
    const id = randomUUID()
    this.#db.run('INSERT INTO workflow_turns (id, root_run_id, run_id, step_id, reserved_at) VALUES (?, ?, ?, ?, ?)', id, owner.rootRunId, owner.runId, owner.stepId, Date.now())
    return id
  }

  /**
   * Records what a reserved turn spent, and adds it to its step and run together, then to each run above
   * and the step there that started the run below. Nothing hears of it until the step's status next moves.
   */
  settle(turnId: string, usage: Usage): void {
    this.#db.transaction(() => {
      if (!this.#db.get('SELECT 1 FROM workflow_turns WHERE id = ? AND settled_at IS NULL', turnId)) return
      this.#db.run('UPDATE workflow_turns SET settled_at = ? WHERE id = ?', Date.now(), turnId)
      this.#add(turnId, usage)
    })
  }

  /** Adds what a turn turns out to have spent once it has ended, wherever settling it added. */
  amend(turnId: string, usage: Partial<Usage>): void {
    this.#db.transaction(() => this.#add(turnId, usage))
  }

  #add(turnId: string, usage: Partial<Usage>): void {
    const params = [usage.inputTokens ?? 0, usage.cacheReadTokens ?? 0, usage.outputTokens ?? 0, usage.costUsd ?? 0, usage.turns ?? 0]
    const turn = this.#db.get<{ run_id: string; step_id: string }>('SELECT run_id, step_id FROM workflow_turns WHERE id = ?', turnId)
    if (!turn) return
    this.#db.run(`UPDATE workflow_turns SET ${ADD} WHERE id = ?`, ...params, turnId)
    this.#db.run(`${ANCESTORS} UPDATE workflow_runs SET ${ADD} WHERE id IN (SELECT run_id FROM ancestors)`, turn.run_id, turn.step_id, ...params)
    this.#db.run(
      `${ANCESTORS} UPDATE workflow_steps SET ${ADD} WHERE (run_id, step_id) IN (SELECT run_id, step_id FROM ancestors)`,
      turn.run_id, turn.step_id, ...params,
    )
  }

  /** Forgets a reserved turn that never settled. */
  release(turnId: string): void {
    this.#db.run('DELETE FROM workflow_turns WHERE id = ? AND settled_at IS NULL', turnId)
  }

  /** Forgets every reserved turn that never settled whose step isn't running, which no turn will settle now. */
  releaseStale(): void {
    this.#db.run(
      `DELETE FROM workflow_turns WHERE settled_at IS NULL AND NOT EXISTS
        (SELECT 1 FROM workflow_steps s WHERE s.run_id = workflow_turns.run_id AND s.step_id = workflow_turns.step_id AND s.status = 'running')`,
    )
  }

  /** Sets a step's turns so far apart from its next attempt's. */
  retire(runId: string, stepId: string): void {
    this.#db.run('UPDATE workflow_turns SET retired_at = ? WHERE run_id = ? AND step_id = ? AND retired_at IS NULL', Date.now(), runId, stepId)
  }

  /**
   * What the turns of a run and every run below it have spent, or with `stepId`, what that step's current
   * attempt has. A turn still running counts as one turn that has spent nothing yet.
   */
  spent(runId: string, stepId?: string): Usage {
    const row = stepId === undefined
      ? this.#db.get(`${DESCENDANTS} ${SUMS} WHERE run_id IN (SELECT id FROM descendants)`, runId)
      : this.#db.get(`${SUMS} WHERE run_id = ? AND step_id = ? AND retired_at IS NULL`, runId, stepId)
    return toUsage(row!)
  }

  /**
   * Moves what a worktree's runs' turns spent to the nearest run above that stays, so the tree's budgets
   * still hold it, and forgets the rest. Runs inside the store's deletion of those runs, before the runs go.
   */
  dropRuns(worktreeId: string): void {
    const doomed = this.#db.all<{ id: string }>('SELECT id FROM workflow_runs WHERE worktree_id = ?', worktreeId)
    for (const { id } of doomed) {
      const survivor = this.#db.get<{ run_id: string; step_id: string }>(
        `${ANCESTORS} SELECT run_id, step_id FROM ancestors
         WHERE depth > 0 AND run_id NOT IN (SELECT id FROM workflow_runs WHERE worktree_id = ?) ORDER BY depth LIMIT 1`,
        id, null, worktreeId,
      )
      if (survivor) this.#db.run('UPDATE workflow_turns SET run_id = ?, step_id = ? WHERE run_id = ?', survivor.run_id, survivor.step_id, id)
    }
    this.#db.run('DELETE FROM workflow_turns WHERE run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)', worktreeId)
  }
}
