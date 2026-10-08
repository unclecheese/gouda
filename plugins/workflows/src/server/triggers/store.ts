import { openDatabase, type Database } from '@gouda/server/db.ts'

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
]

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

  /** Records the run the trigger started, or null when it was skipped. */
  recordFire(fire: TriggerFire, runId: string | null): void {
    this.#db.run(
      'INSERT OR IGNORE INTO workflow_trigger_fires (workflow_id, worktree_id, trigger_id, subject, run_id, fired_at) VALUES (?, ?, ?, ?, ?, ?)',
      fire.workflowId, fire.worktreeId, fire.triggerId, fire.subject, runId, Date.now(),
    )
  }
}

export const triggerKey = (workflowId: string, triggerId: string): string => `${workflowId}#${triggerId}`
