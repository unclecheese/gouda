import { randomUUID } from 'node:crypto'
import { openDatabase, type Database, type Row } from '@gouda/server/db.ts'
import type { JsonValue, LoadedWorkflow, WorkflowDef, WorkflowPosture, WorkflowRun, WorkflowRunDetail, WorkflowRunStatus, WorkflowRunTrigger, WorkflowStep, WorkflowStepStatus, WorkflowValue } from '../contract.ts'
import { DispatchLedger } from './dispatch-ledger.ts'
import { ANCESTORS, assignments, DESCENDANTS, toUsage, type Columns } from './sql.ts'
import { TurnLedger } from './turn-ledger.ts'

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
  `ALTER TABLE workflow_steps ADD COLUMN waiting_since INTEGER;`,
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

export type RunPatch = Partial<Pick<RunRecord, 'status' | 'def' | 'outputs' | 'deadlineAt' | 'error'>>
export type StepPatch = Partial<Pick<WorkflowStep, 'status' | 'inputs' | 'result' | 'structured' | 'sessionId' | 'iteration' | 'error' | 'worktreeId'>> & {
  waitingSince?: number | null
}

const json = (text: unknown): unknown => (typeof text === 'string' ? JSON.parse(text) : null)
// A patch leaves out the fields it doesn't set, so a null here clears the column.
const encode = (value: unknown): string | null => (value === undefined || value === null ? null : JSON.stringify(value))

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
export const runForDetail = ({ parentRunId, parentStepId: _step, rootRunId, invocationKey: _key, graph: _graph, ...run }: RunRecord) =>
  ({ ...run, ...(parentRunId ? { rootRunId } : {}) })

export const runSummary = (record: RunRecord): WorkflowRun => {
  const { def: _def, inputs: _inputs, outputs: _outputs, deadlineAt: _deadline, ...run } = runForDetail(record)
  return run
}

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
  ...(row.waiting_since != null ? { waitingSince: row.waiting_since as number } : {}),
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
})

const RUN_COLUMNS: Columns<RunPatch> = {
  status: ['status', (value) => value],
  def: ['def_json', encode],
  outputs: ['outputs_json', encode],
  deadlineAt: ['deadline_at', (value) => value ?? null],
  error: ['error', (value) => value ?? null],
}

const STEP_COLUMNS: Columns<StepPatch> = {
  status: ['status', (value) => value],
  inputs: ['inputs_json', encode],
  result: ['result_json', encode],
  structured: ['structured_json', encode],
  sessionId: ['session_id', (value) => value ?? null],
  iteration: ['iteration', (value) => value],
  error: ['error', (value) => value ?? null],
  worktreeId: ['worktree_id', (value) => value ?? null],
  waitingSince: ['waiting_since', (value) => value ?? null],
}

/** The workflows plugin's own SQLite file: its runs and their steps, and the ledgers of the dispatches and turns they make. */
export class WorkflowStore {
  readonly #db: Database
  readonly dispatches: DispatchLedger
  readonly turns: TurnLedger

  constructor(dataDir: string) {
    this.#db = openDatabase(dataDir, 'workflows.sqlite', MIGRATIONS)
    this.dispatches = new DispatchLedger(this.#db)
    this.turns = new TurnLedger(this.#db)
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

  /** The ids of a run and every run below it. */
  descendants(runId: string): string[] {
    return this.#db.all<{ id: string }>(`${DESCENDANTS} SELECT id FROM descendants`, runId).map((row) => row.id)
  }

  /** A run and each run above it, nearest first. */
  ancestry(runId: string): RunRecord[] {
    return this.#db.all(`${ANCESTORS} SELECT r.* FROM ancestors JOIN workflow_runs r ON r.id = ancestors.run_id ORDER BY ancestors.depth`, runId, null).map(toRun)
  }

  /**
   * Removes a worktree's runs, their steps, their turns and the dispatches they made. A run that a run
   * elsewhere started leaves its dispatch dead, and what its turns spent moves to the nearest run above
   * that stays, so the tree's budgets still hold it.
   */
  deleteRuns(worktreeId: string): void {
    this.#db.transaction(() => {
      this.turns.dropRuns(worktreeId)
      this.dispatches.dropRuns(worktreeId)
      this.#db.run('DELETE FROM workflow_steps WHERE run_id IN (SELECT id FROM workflow_runs WHERE worktree_id = ?)', worktreeId)
      this.#db.run('DELETE FROM workflow_runs WHERE worktree_id = ?', worktreeId)
    })
  }

  updateRun(id: string, patch: RunPatch): void {
    const { sql, params } = assignments(patch, RUN_COLUMNS)
    this.#db.run(`UPDATE workflow_runs SET ${sql} WHERE id = ?`, ...params, id)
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
