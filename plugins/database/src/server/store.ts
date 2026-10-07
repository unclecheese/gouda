import { randomUUID } from 'node:crypto'
import { openDatabase, type Database } from '@gouda/server/db.ts'
import { badRequest } from '@gouda/server/http.ts'
import {
  DEFAULT_DATABASE_SETTINGS,
  MAX_QUERY_NAME,
  MAX_QUERY_NOTES,
  MAX_QUERY_SQL,
  type DatabaseSavedQuery,
  type DatabaseSaveQuery,
  type DatabaseSchemaSource,
  type DatabaseSettings,
} from '../contract.ts'

// Append-only, like the service's own list.
const MIGRATIONS: string[] = [
  `CREATE TABLE project_settings (
    project_id TEXT PRIMARY KEY,
    url_command TEXT NOT NULL,
    schema_source TEXT NOT NULL,
    schema_script TEXT NOT NULL,
    schema_file TEXT NOT NULL,
    schema_notes TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
  `CREATE TABLE scratch (
    worktree_id TEXT PRIMARY KEY,
    sql TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
  `CREATE TABLE saved_queries (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    notes TEXT NOT NULL,
    sql TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (project_id, name)
  );`,
]

type SettingsRow = { url_command: string; schema_source: DatabaseSchemaSource; schema_script: string; schema_file: string; schema_notes: string }

type SavedQueryRow = { id: string; name: string; notes: string; sql: string; created_at: number; updated_at: number }

const savedQueryOf = (row: SavedQueryRow): DatabaseSavedQuery => ({
  id: row.id, name: row.name, notes: row.notes, sql: row.sql, createdAt: row.created_at, updatedAt: row.updated_at,
})

const TEXT_CAPS = { urlCommand: 4000, schemaScript: 4000, schemaFile: 1000, schemaNotes: 8000 } as const
const SOURCES: readonly DatabaseSchemaSource[] = ['live', 'script', 'file']

/** `current` with the fields in `input` applied. Oversized text is refused, never truncated. */
export function patchSettings(current: DatabaseSettings, input: unknown): DatabaseSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('invalid_setting', 'Send the settings to change as an object.')
  const next = { ...current }
  for (const [key, value] of Object.entries(input)) {
    if (key === 'schemaSource') {
      if (!SOURCES.includes(value as DatabaseSchemaSource)) throw badRequest('invalid_setting', 'schemaSource is live, script or file.')
      next.schemaSource = value as DatabaseSchemaSource
    } else if (key in TEXT_CAPS) {
      const cap = TEXT_CAPS[key as keyof typeof TEXT_CAPS]
      if (typeof value !== 'string') throw badRequest('invalid_setting', `${key} must be text.`)
      if (value.length > cap) throw badRequest('too_long', `${key} is longer than ${cap} characters.`)
      next[key as keyof typeof TEXT_CAPS] = value
    } else {
      throw badRequest('unknown_setting', `Unknown setting: ${key}`)
    }
  }
  return next
}

/** The query to save, trimmed. Blank or oversized input is refused, never truncated. */
export function saveQueryInput(input: Record<string, unknown>): DatabaseSaveQuery {
  const { name, notes, sql } = input
  if (typeof name !== 'string' || typeof notes !== 'string' || typeof sql !== 'string') throw badRequest('invalid_query', 'Send the name, notes and SQL as text.')
  const query = { name: name.trim(), notes: notes.trim(), sql: sql.trim() }
  if (!query.name) throw badRequest('invalid_query', 'Give the query a name.')
  if (!query.sql) throw badRequest('invalid_query', 'Write some SQL to save.')
  if (query.name.length > MAX_QUERY_NAME) throw badRequest('too_long', `The name is longer than ${MAX_QUERY_NAME} characters.`)
  if (query.notes.length > MAX_QUERY_NOTES) throw badRequest('too_long', `The notes are longer than ${MAX_QUERY_NOTES} characters.`)
  if (query.sql.length > MAX_QUERY_SQL) throw badRequest('too_long', `The SQL is longer than ${MAX_QUERY_SQL} characters.`)
  return query
}

/** The Database tool's own SQLite file: each project's settings and saved queries, and each worktree's scratch query. */
export class DatabaseStore {
  readonly db: Database

  constructor(dataDir: string) {
    this.db = openDatabase(dataDir, 'database.sqlite', MIGRATIONS)
  }

  settings(projectId: string): DatabaseSettings {
    const row = this.db.get<SettingsRow>('SELECT * FROM project_settings WHERE project_id = ?', projectId)
    if (!row) return { ...DEFAULT_DATABASE_SETTINGS }
    return { urlCommand: row.url_command, schemaSource: row.schema_source, schemaScript: row.schema_script, schemaFile: row.schema_file, schemaNotes: row.schema_notes }
  }

  writeSettings(projectId: string, settings: DatabaseSettings): void {
    this.db.run(
      `INSERT INTO project_settings (project_id, url_command, schema_source, schema_script, schema_file, schema_notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET url_command = excluded.url_command, schema_source = excluded.schema_source,
         schema_script = excluded.schema_script, schema_file = excluded.schema_file, schema_notes = excluded.schema_notes, updated_at = excluded.updated_at`,
      projectId, settings.urlCommand, settings.schemaSource, settings.schemaScript, settings.schemaFile, settings.schemaNotes, Date.now(),
    )
  }

  scratch(worktreeId: string): string {
    return this.db.get<{ sql: string }>('SELECT sql FROM scratch WHERE worktree_id = ?', worktreeId)?.sql ?? ''
  }

  writeScratch(worktreeId: string, sql: string): void {
    this.db.run(
      'INSERT INTO scratch (worktree_id, sql, updated_at) VALUES (?, ?, ?) ON CONFLICT (worktree_id) DO UPDATE SET sql = excluded.sql, updated_at = excluded.updated_at',
      worktreeId, sql, Date.now(),
    )
  }

  savedQueries(projectId: string): DatabaseSavedQuery[] {
    return this.db.all<SavedQueryRow>('SELECT * FROM saved_queries WHERE project_id = ? ORDER BY name COLLATE NOCASE, name', projectId).map(savedQueryOf)
  }

  /** Saves the query under its name in the project, overwriting the one already there. */
  saveQuery(projectId: string, query: DatabaseSaveQuery): DatabaseSavedQuery {
    const now = Date.now()
    this.db.run(
      `INSERT INTO saved_queries (id, project_id, name, notes, sql, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, name) DO UPDATE SET notes = excluded.notes, sql = excluded.sql, updated_at = excluded.updated_at`,
      randomUUID(), projectId, query.name, query.notes, query.sql, now, now,
    )
    return savedQueryOf(this.db.get<SavedQueryRow>('SELECT * FROM saved_queries WHERE project_id = ? AND name = ?', projectId, query.name)!)
  }

  /** Deletes the project's query with this id. False when the project has no such query. */
  deleteSavedQuery(projectId: string, id: string): boolean {
    if (!this.db.get('SELECT id FROM saved_queries WHERE project_id = ? AND id = ?', projectId, id)) return false
    this.db.run('DELETE FROM saved_queries WHERE project_id = ? AND id = ?', projectId, id)
    return true
  }

  forgetProject(projectId: string): void {
    this.db.run('DELETE FROM project_settings WHERE project_id = ?', projectId)
    this.db.run('DELETE FROM saved_queries WHERE project_id = ?', projectId)
  }

  forgetWorktree(worktreeId: string): void {
    this.db.run('DELETE FROM scratch WHERE worktree_id = ?', worktreeId)
  }

  close(): void {
    this.db.close()
  }
}
