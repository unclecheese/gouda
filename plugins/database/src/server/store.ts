import { openDatabase, type Database } from '@gouda/server/db.ts'
import { badRequest } from '@gouda/server/http.ts'
import { DEFAULT_DATABASE_SETTINGS, type DatabaseSchemaSource, type DatabaseSettings } from '../contract.ts'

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
]

export const openDatabaseStore = (dataDir: string): Database => openDatabase(dataDir, 'database.sqlite', MIGRATIONS)

type SettingsRow = { url_command: string; schema_source: DatabaseSchemaSource; schema_script: string; schema_file: string; schema_notes: string }

export function readSettings(db: Database, projectId: string): DatabaseSettings {
  const row = db.get<SettingsRow>('SELECT * FROM project_settings WHERE project_id = ?', projectId)
  if (!row) return { ...DEFAULT_DATABASE_SETTINGS }
  return { urlCommand: row.url_command, schemaSource: row.schema_source, schemaScript: row.schema_script, schemaFile: row.schema_file, schemaNotes: row.schema_notes }
}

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

export function writeSettings(db: Database, projectId: string, settings: DatabaseSettings): void {
  db.run(
    `INSERT INTO project_settings (project_id, url_command, schema_source, schema_script, schema_file, schema_notes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET url_command = excluded.url_command, schema_source = excluded.schema_source,
       schema_script = excluded.schema_script, schema_file = excluded.schema_file, schema_notes = excluded.schema_notes, updated_at = excluded.updated_at`,
    projectId, settings.urlCommand, settings.schemaSource, settings.schemaScript, settings.schemaFile, settings.schemaNotes, Date.now(),
  )
}

export const forgetSettings = (db: Database, projectId: string): void => db.run('DELETE FROM project_settings WHERE project_id = ?', projectId)

export const readScratch = (db: Database, worktreeId: string): string =>
  db.get<{ sql: string }>('SELECT sql FROM scratch WHERE worktree_id = ?', worktreeId)?.sql ?? ''

export const writeScratch = (db: Database, worktreeId: string, sql: string): void =>
  db.run(
    'INSERT INTO scratch (worktree_id, sql, updated_at) VALUES (?, ?, ?) ON CONFLICT (worktree_id) DO UPDATE SET sql = excluded.sql, updated_at = excluded.updated_at',
    worktreeId, sql, Date.now(),
  )

export const forgetScratch = (db: Database, worktreeId: string): void => db.run('DELETE FROM scratch WHERE worktree_id = ?', worktreeId)
