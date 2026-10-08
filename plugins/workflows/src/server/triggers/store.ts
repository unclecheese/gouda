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
]

/** One trigger firing for one thing, such as a pull request or a failing commit. It fires for it only once. */
export type TriggerFire = { workflowId: string; worktreeId: string; index: number; subject: string }

/** Which triggers each project has switched on, whether it has paused them all, and what they have fired for. */
export class TriggerStore {
  readonly #db: Database

  constructor(dataDir: string) {
    this.#db = openDatabase(dataDir, 'workflow-triggers.sqlite', MIGRATIONS)
  }

  close(): void {
    this.#db.close()
  }

  /** The project's switched-on triggers, as `<workflowId>#<index>`. Every other trigger is off. */
  enabled(projectId: string): Set<string> {
    const rows = this.#db.all<{ workflow_id: string; trigger_index: number }>(
      'SELECT workflow_id, trigger_index FROM workflow_trigger_settings WHERE project_id = ? AND enabled = 1', projectId,
    )
    return new Set(rows.map((row) => triggerKey(row.workflow_id, row.trigger_index)))
  }

  setEnabled(projectId: string, workflowId: string, index: number, enabled: boolean): void {
    this.#db.run(
      `INSERT INTO workflow_trigger_settings (project_id, workflow_id, trigger_index, enabled, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id, workflow_id, trigger_index) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      projectId, workflowId, index, enabled ? 1 : 0, Date.now(),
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
      'SELECT 1 FROM workflow_trigger_fires WHERE workflow_id = ? AND worktree_id = ? AND trigger_index = ? AND subject = ?',
      fire.workflowId, fire.worktreeId, fire.index, fire.subject,
    ) !== undefined
  }

  recordFire(fire: TriggerFire, runId: string): void {
    this.#db.run(
      'INSERT OR IGNORE INTO workflow_trigger_fires (workflow_id, worktree_id, trigger_index, subject, run_id, fired_at) VALUES (?, ?, ?, ?, ?, ?)',
      fire.workflowId, fire.worktreeId, fire.index, fire.subject, runId, Date.now(),
    )
  }
}

export const triggerKey = (workflowId: string, index: number): string => `${workflowId}#${index}`
