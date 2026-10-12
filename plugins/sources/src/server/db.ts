import { openDatabase, type Database } from '@gouda/server/db.ts'

// Append-only, like the service's own list.
const MIGRATIONS = [
  `CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    account TEXT NOT NULL,
    secret TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
]

export const openSourcesDatabase = (dataDir: string): Database => openDatabase(dataDir, 'sources.sqlite', MIGRATIONS)
