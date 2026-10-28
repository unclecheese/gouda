import type { Database } from '@gouda/server/db.ts'
import type { ProjectSource } from '../contract.ts'

/** Which teams or projects of each connection a Gouda project shows. A project with none shows nothing. */
export class ProjectSourceStore {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  list(projectId: string): ProjectSource[] {
    return this.#db.all<{ connection_id: string; scope_id: string }>(
      'SELECT connection_id, scope_id FROM project_sources WHERE project_id = ? ORDER BY rowid',
      projectId,
    ).map((row) => ({ connectionId: row.connection_id, scopeId: row.scope_id }))
  }

  /** The scopes the project maps for each of `provider`'s connections. */
  scopesFor(projectId: string, provider: string): Map<string, string[]> {
    const rows = this.#db.all<{ connection_id: string; scope_id: string }>(
      `SELECT ps.connection_id, ps.scope_id FROM project_sources ps JOIN connections c ON c.id = ps.connection_id
       WHERE ps.project_id = ? AND c.provider = ? ORDER BY c.created_at, c.rowid, ps.rowid`,
      projectId, provider,
    )
    const scopes = new Map<string, string[]>()
    for (const row of rows) scopes.set(row.connection_id, [...(scopes.get(row.connection_id) ?? []), row.scope_id])
    return scopes
  }

  /** The projects that show items from any connection. */
  projects(): string[] {
    return this.#db.all<{ project_id: string }>('SELECT DISTINCT project_id FROM project_sources ORDER BY project_id').map((row) => row.project_id)
  }

  replace(projectId: string, sources: ProjectSource[]): void {
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM project_sources WHERE project_id = ?', projectId)
      for (const source of sources) {
        this.#db.run('INSERT OR IGNORE INTO project_sources (project_id, connection_id, scope_id) VALUES (?, ?, ?)', projectId, source.connectionId, source.scopeId)
      }
    })
  }

  forgetProject(projectId: string): void {
    this.#db.run('DELETE FROM project_sources WHERE project_id = ?', projectId)
  }

  forgetConnection(connectionId: string): void {
    this.#db.run('DELETE FROM project_sources WHERE connection_id = ?', connectionId)
  }
}
