import { openDatabase, type Database } from '@gouda/server/db.ts'
import type { ScheduleOutcome, ScheduleSlot } from '../../contract.ts'

// Append-only. Kept apart from the run rows: these outlive any run, and say what may start one.
const MIGRATIONS = [
  `CREATE TABLE workflow_trigger_settings (
    project_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    trigger_index INTEGER NOT NULL,
    enabled INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, workflow_id, trigger_index)
  );
  CREATE TABLE workflow_trigger_projects (
    project_id TEXT PRIMARY KEY,
    paused INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE workflow_trigger_fires (
    workflow_id TEXT NOT NULL,
    worktree_id TEXT NOT NULL,
    trigger_index INTEGER NOT NULL,
    subject TEXT NOT NULL,
    run_id TEXT NOT NULL,
    fired_at INTEGER NOT NULL,
    PRIMARY KEY (workflow_id, worktree_id, trigger_index, subject)
  );`,
  // A trigger is known by its id, or by what it does, rather than where its file lists it. Switches and
  // fires kept by position can't be told apart from another trigger's, so they go.
  `DROP TABLE workflow_trigger_settings;
  DROP TABLE workflow_trigger_fires;
  CREATE TABLE workflow_trigger_settings (
    project_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, workflow_id, trigger_id)
  );
  CREATE TABLE workflow_trigger_fires (
    workflow_id TEXT NOT NULL,
    worktree_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    run_id TEXT,
    fired_at INTEGER NOT NULL,
    PRIMARY KEY (workflow_id, worktree_id, trigger_id, subject)
  );`,
  // A schedule's slots are fires too, kept against its project, since each runs in a worktree made for
  // it: a slot's worktree_id holds its project's id.
  `ALTER TABLE workflow_trigger_fires ADD COLUMN outcome TEXT;
  ALTER TABLE workflow_trigger_fires ADD COLUMN reason TEXT;
  CREATE TABLE workflow_schedule_state (
    project_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    cadence TEXT NOT NULL,
    anchor_at INTEGER NOT NULL,
    next_due_at INTEGER NOT NULL,
    last_slot TEXT,
    last_outcome TEXT,
    last_run_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, workflow_id, trigger_id)
  );`,
]

/** How many of a schedule's slots the ledger keeps. */
const KEPT_SLOTS = 20

/** A schedule trigger of a workflow, in a project. */
export type ScheduleKey = { projectId: string; workflowId: string; triggerId: string }

/**
 * Where a schedule stands: the cadence and zone it was last read with, the instant its `every` slots
 * count from, when it is next due, and the last slot it ran and what came of it.
 */
export type ScheduleState = {
  cadence: string
  anchorAt: number
  nextDueAt: number
  lastSlot: string | null
  lastOutcome: ScheduleOutcome | null
  lastRunId: string | null
}

/** One trigger firing for one thing, such as a pull request or a failing commit. It fires for it only once, or is skipped for it once. */
export type TriggerFire = { workflowId: string; worktreeId: string; triggerId: string; subject: string }

/** Which triggers each project has switched on, whether it has paused them all, and what they have fired for. */
export class TriggerStore {
  readonly #db: Database

  constructor(dataDir: string) {
    this.#db = openDatabase(dataDir, 'workflow-triggers.sqlite', MIGRATIONS)
  }

  close(): void {
    this.#db.close()
  }

  /** The project's switched-on triggers, as `<workflowId>#<triggerId>`. Every other trigger is off. */
  enabled(projectId: string): Set<string> {
    const rows = this.#db.all<{ workflow_id: string; trigger_id: string }>(
      'SELECT workflow_id, trigger_id FROM workflow_trigger_settings WHERE project_id = ? AND enabled = 1', projectId,
    )
    return new Set(rows.map((row) => triggerKey(row.workflow_id, row.trigger_id)))
  }

  setEnabled(projectId: string, workflowId: string, triggerId: string, enabled: boolean): void {
    this.#db.run(
      `INSERT INTO workflow_trigger_settings (project_id, workflow_id, trigger_id, enabled, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id, workflow_id, trigger_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      projectId, workflowId, triggerId, enabled ? 1 : 0, Date.now(),
    )
  }

  paused(projectId: string): boolean {
    return this.#db.get<{ paused: number }>('SELECT paused FROM workflow_trigger_projects WHERE project_id = ?', projectId)?.paused === 1
  }

  setPaused(projectId: string, paused: boolean): void {
    this.#db.run(
      `INSERT INTO workflow_trigger_projects (project_id, paused, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at`,
      projectId, paused ? 1 : 0, Date.now(),
    )
  }

  hasFired(fire: TriggerFire): boolean {
    return this.#db.get(
      'SELECT 1 FROM workflow_trigger_fires WHERE workflow_id = ? AND worktree_id = ? AND trigger_id = ? AND subject = ?',
      fire.workflowId, fire.worktreeId, fire.triggerId, fire.subject,
    ) !== undefined
  }

  /** Records the run the trigger started, or null when it was skipped or is yet to start one. */
  recordFire(fire: TriggerFire, runId: string | null): void {
    this.#db.run(
      `INSERT INTO workflow_trigger_fires (workflow_id, worktree_id, trigger_id, subject, run_id, fired_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workflow_id, worktree_id, trigger_id, subject) DO UPDATE SET run_id = coalesce(excluded.run_id, run_id)`,
      fire.workflowId, fire.worktreeId, fire.triggerId, fire.subject, runId, Date.now(),
    )
  }

  schedule(key: ScheduleKey): ScheduleState | undefined {
    const row = this.#db.get<{ cadence: string; anchor_at: number; next_due_at: number; last_slot: string | null; last_outcome: ScheduleOutcome | null; last_run_id: string | null }>(
      'SELECT * FROM workflow_schedule_state WHERE project_id = ? AND workflow_id = ? AND trigger_id = ?', key.projectId, key.workflowId, key.triggerId,
    )
    return row && { cadence: row.cadence, anchorAt: row.anchor_at, nextDueAt: row.next_due_at, lastSlot: row.last_slot, lastOutcome: row.last_outcome, lastRunId: row.last_run_id }
  }

  /** Whether the project has a schedule the scheduler has seen. */
  hasSchedules(projectId: string): boolean {
    return this.#db.get('SELECT 1 FROM workflow_schedule_state WHERE project_id = ?', projectId) !== undefined
  }

  /** Sets when the schedule is next due, read with `cadence`, its `every` slots counting from `anchorAt`. */
  setSchedule(key: ScheduleKey, { cadence, anchorAt, nextDueAt }: Pick<ScheduleState, 'cadence' | 'anchorAt' | 'nextDueAt'>): void {
    this.#db.run(
      `INSERT INTO workflow_schedule_state (project_id, workflow_id, trigger_id, cadence, anchor_at, next_due_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, workflow_id, trigger_id) DO UPDATE SET
         cadence = excluded.cadence, anchor_at = excluded.anchor_at, next_due_at = excluded.next_due_at, updated_at = excluded.updated_at`,
      key.projectId, key.workflowId, key.triggerId, cadence, anchorAt, nextDueAt, Date.now(),
    )
  }

  /**
   * Claims a slot for the schedule, at `at`, moving it on to `nextDueAt` when given. False when the slot
   * was claimed before, so each runs at most once. The ledger keeps the schedule's last slots, each a
   * fire whose `worktree_id` holds the project's id.
   */
  claimSlot(key: ScheduleKey, subject: string, at: number, nextDueAt?: number): boolean {
    return this.#db.transaction(() => {
      const { projectId, workflowId, triggerId } = key
      if (nextDueAt !== undefined) {
        this.#db.run(
          'UPDATE workflow_schedule_state SET next_due_at = ?, updated_at = ? WHERE project_id = ? AND workflow_id = ? AND trigger_id = ?',
          nextDueAt, Date.now(), projectId, workflowId, triggerId,
        )
      }
      if (this.hasFired({ workflowId, worktreeId: projectId, triggerId, subject })) return false
      this.#db.run(
        'INSERT INTO workflow_trigger_fires (workflow_id, worktree_id, trigger_id, subject, run_id, fired_at, outcome) VALUES (?, ?, ?, ?, NULL, ?, ?)',
        workflowId, projectId, triggerId, subject, at, 'claimed',
      )
      this.#db.run(
        `DELETE FROM workflow_trigger_fires WHERE workflow_id = ? AND worktree_id = ? AND trigger_id = ? AND rowid NOT IN (
           SELECT rowid FROM workflow_trigger_fires WHERE workflow_id = ? AND worktree_id = ? AND trigger_id = ? ORDER BY fired_at DESC, rowid DESC LIMIT ?)`,
        workflowId, projectId, triggerId, workflowId, projectId, triggerId, KEPT_SLOTS,
      )
      this.#settled(key, subject, 'claimed', null)
      return true
    })
  }

  /** Records what came of a claimed slot. */
  settleSlot(key: ScheduleKey, subject: string, outcome: Exclude<ScheduleOutcome, 'claimed'>, runId: string | null, reason: string | null): void {
    this.#db.run(
      'UPDATE workflow_trigger_fires SET outcome = ?, run_id = ?, reason = ? WHERE workflow_id = ? AND worktree_id = ? AND trigger_id = ? AND subject = ?',
      outcome, runId, reason, key.workflowId, key.projectId, key.triggerId, subject,
    )
    this.#settled(key, subject, outcome, runId)
  }

  #settled(key: ScheduleKey, subject: string, outcome: ScheduleOutcome, runId: string | null): void {
    this.#db.run(
      'UPDATE workflow_schedule_state SET last_slot = ?, last_outcome = ?, last_run_id = ?, updated_at = ? WHERE project_id = ? AND workflow_id = ? AND trigger_id = ?',
      subject, outcome, runId, Date.now(), key.projectId, key.workflowId, key.triggerId,
    )
  }

  /**
   * A slot still claimed when the service started never got its run: the service stopped while its
   * worktree was being made. Each is recorded as couldn't run, and returned.
   */
  abandonClaims(reason: string): Array<ScheduleKey & { subject: string }> {
    return this.#db.transaction(() => {
      const claimed = this.#db.all<{ workflow_id: string; worktree_id: string; trigger_id: string; subject: string }>(
        "SELECT workflow_id, worktree_id, trigger_id, subject FROM workflow_trigger_fires WHERE outcome = 'claimed'",
      )
      this.#db.run("UPDATE workflow_trigger_fires SET outcome = 'couldnt-run', reason = ? WHERE outcome = 'claimed'", reason)
      this.#db.run("UPDATE workflow_schedule_state SET last_outcome = 'couldnt-run' WHERE last_outcome = 'claimed'")
      return claimed.map((row) => ({ projectId: row.worktree_id, workflowId: row.workflow_id, triggerId: row.trigger_id, subject: row.subject }))
    })
  }

  /** The schedule's slots the ledger keeps, newest first. */
  slots(key: ScheduleKey): ScheduleSlot[] {
    return this.#db.all<{ subject: string; outcome: ScheduleOutcome; run_id: string | null; reason: string | null; fired_at: number }>(
      `SELECT subject, outcome, run_id, reason, fired_at FROM workflow_trigger_fires
       WHERE workflow_id = ? AND worktree_id = ? AND trigger_id = ? ORDER BY fired_at DESC, rowid DESC`,
      key.workflowId, key.projectId, key.triggerId,
    ).map((row) => ({ subject: row.subject, outcome: row.outcome, runId: row.run_id, reason: row.reason, at: row.fired_at }))
  }
}

export const triggerKey = (workflowId: string, triggerId: string): string => `${workflowId}#${triggerId}`
