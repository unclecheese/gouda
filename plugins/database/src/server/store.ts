import { openDatabase, type Database } from '@gouda/server/db.ts'

// Append-only, like the service's own list.
const MIGRATIONS: string[] = [
  `CREATE TABLE scratch (
    worktree_id TEXT PRIMARY KEY,
    sql TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
]

export const openDatabaseStore = (dataDir: string): Database => openDatabase(dataDir, 'database.sqlite', MIGRATIONS)

export const readScratch = (db: Database, worktreeId: string): string =>
  db.get<{ sql: string }>('SELECT sql FROM scratch WHERE worktree_id = ?', worktreeId)?.sql ?? ''

export const writeScratch = (db: Database, worktreeId: string, sql: string): void =>
  db.run(
    'INSERT INTO scratch (worktree_id, sql, updated_at) VALUES (?, ?, ?) ON CONFLICT (worktree_id) DO UPDATE SET sql = excluded.sql, updated_at = excluded.updated_at',
    worktreeId, sql, Date.now(),
  )

export const forgetScratch = (db: Database, worktreeId: string): void => db.run('DELETE FROM scratch WHERE worktree_id = ?', worktreeId)
