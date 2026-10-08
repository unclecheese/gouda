import { randomUUID } from 'node:crypto'
import type { Usage } from '@gouda/protocol/domain.ts'
import { openDatabase, type Database, type Row } from '@gouda/server/db.ts'
import type { JsonValue, WorkflowDef, WorkflowPosture, WorkflowRun, WorkflowRunDetail, WorkflowRunStatus, WorkflowRunTrigger, WorkflowStep, WorkflowStepStatus, WorkflowValue } from '../contract.ts'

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
]

/** A run with what it froze when it started, without its steps. */
export type RunRecord = Omit<WorkflowRunDetail, 'steps'>

export type NewRun = { worktreeId: string; workflowId: string; def: WorkflowDef; inputs: Record<string, WorkflowValue>; deadlineAt: number | null; trigger?: WorkflowRunTrigger }

/** Where a turn's spend lands: the run at the top of its tree, its run, and its step by definition id. */
export type TurnOwner = { rootRunId: string; runId: string; stepId: string }

export type RunPatch = Partial<Pick<RunRecord, 'status' | 'def' | 'outputs' | 'deadlineAt' | 'error'>>
export type StepPatch = Partial<Pick<WorkflowStep, 'status' | 'inputs' | 'result' | 'structured' | 'sessionId' | 'iteration' | 'error'>>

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
})

export const runSummary = ({ def: _def, inputs: _inputs, outputs: _outputs, deadlineAt: _deadline, ...run }: RunRecord): WorkflowRun => run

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
}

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
    const id = randomUUID()
    const now = Date.now()
    this.#db.transaction(() => {
      this.#db.run(
        `INSERT INTO workflow_runs (id, worktree_id, workflow_id, name, status, posture, def_json, inputs_json, deadline_at, trigger_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`,
        id, run.worktreeId, run.workflowId, run.def.name, run.def.posture ?? 'gated', JSON.stringify(run.def), JSON.stringify(run.inputs), run.deadlineAt, encode(run.trigger), now, now,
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

  /** Removes a worktree's runs, their steps and their turns. */
  deleteRuns(worktreeId: string): void {
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM workflow_turns WHERE run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)', worktreeId)
      this.#db.run('DELETE FROM workflow_steps WHERE run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)', worktreeId)
      this.#db.run('DELETE FROM workflow_runs WHERE worktree_id = ?', worktreeId)
    })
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

  /** Records what a reserved turn spent, and adds it to its step and run together. */
  settleTurn(turnId: string, usage: Usage): void {
    const params = [usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costUsd, usage.turns]
    const add = 'input_tokens = input_tokens + ?, cache_read_tokens = cache_read_tokens + ?, output_tokens = output_tokens + ?, cost_usd = cost_usd + ?, turns = turns + ?'
    this.#db.transaction(() => {
      const turn = this.#db.get<{ run_id: string; step_id: string }>('SELECT run_id, step_id FROM workflow_turns WHERE id = ? AND settled_at IS NULL', turnId)
      if (!turn) return
      this.#db.run(`UPDATE workflow_turns SET ${add}, settled_at = ? WHERE id = ?`, ...params, Date.now(), turnId)
      this.#db.run(`UPDATE workflow_runs SET ${add} WHERE id = ?`, ...params, turn.run_id)
      this.#db.run(`UPDATE workflow_steps SET ${add} WHERE run_id = ? AND step_id = ?`, ...params, turn.run_id, turn.step_id)
    })
  }

  /** Sets a step's turns so far apart from its next attempt's. */
  retireTurns(runId: string, stepId: string): void {
    this.#db.run('UPDATE workflow_turns SET retired_at = ? WHERE run_id = ? AND step_id = ? AND retired_at IS NULL', Date.now(), runId, stepId)
  }

  /**
   * What a run's turns have spent, or with `stepId`, what that step's current attempt has. A turn still
   * running counts as one turn that has spent nothing yet.
   */
  spent(runId: string, stepId?: string): Usage {
    const row = this.#db.get(
      `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(cost_usd), 0) AS cost_usd,
        COALESCE(SUM(CASE WHEN settled_at IS NULL THEN 1 ELSE turns END), 0) AS turns
       FROM workflow_turns WHERE run_id = ?${stepId === undefined ? '' : ' AND step_id = ? AND retired_at IS NULL'}`,
      runId, ...(stepId === undefined ? [] : [stepId]),
    )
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
