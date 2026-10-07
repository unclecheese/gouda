import { openDatabase, type Database } from '@gouda/server/db.ts'

// Append-only, like the service's own list.
const MIGRATIONS: string[] = []

export const openDatabaseStore = (dataDir: string): Database => openDatabase(dataDir, 'database.sqlite', MIGRATIONS)
