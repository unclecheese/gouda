import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { join } from 'node:path'

export type Row = Record<string, unknown>

export type Database = {
  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[]
  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined
  run(sql: string, ...params: SQLInputValue[]): void
  transaction<T>(fn: () => T): T
  close(): void
}

// Append-only. Each entry runs once, in order, tracked by `user_version`.
const MIGRATIONS: string[] = [
  `CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    colour TEXT NOT NULL,
    github_repo TEXT,
    default_branch TEXT NOT NULL,
    post_create_command TEXT,
    sort INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE worktrees (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    branch TEXT NOT NULL,
    path TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    archived_at INTEGER,
    pr_number INTEGER,
    provisioning TEXT,
    sort INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX worktrees_project ON worktrees(project_id);
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );`,
  `ALTER TABLE projects ADD COLUMN label TEXT;
  ALTER TABLE projects ADD COLUMN icon_path TEXT;
  ALTER TABLE projects ADD COLUMN icon_scanned INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE projects ADD COLUMN icon_background INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE worktrees ADD COLUMN name_custom INTEGER NOT NULL DEFAULT 0;
  UPDATE worktrees SET name_custom = 1 WHERE is_primary = 0 AND name != branch;`,
  `ALTER TABLE worktrees ADD COLUMN origin TEXT;`,
  `UPDATE worktrees SET origin = json_set(origin, '$.branch', branch) WHERE json_extract(origin, '$.kind') = 'schedule';`,
  `ALTER TABLE projects ADD COLUMN base_remote TEXT NOT NULL DEFAULT 'origin';`,
  `ALTER TABLE projects ADD COLUMN test_patterns TEXT;`,
]

const plain = <T>(row: unknown): T => (row && typeof row === 'object' ? { ...row } : row) as T

export function openDatabase(dataDir: string, file = 'gouda.sqlite', migrations: string[] = MIGRATIONS): Database {
  const sqlite = new DatabaseSync(join(dataDir, file), { enableForeignKeyConstraints: false })
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  const db: Database = {
    all: (sql, ...params) => sqlite.prepare(sql).all(...params).map((row) => plain(row)),
    get: (sql, ...params) => {
      const row = sqlite.prepare(sql).get(...params)
      return row === undefined ? undefined : plain(row)
    },
    run: (sql, ...params) => {
      sqlite.prepare(sql).run(...params)
    },
    transaction(fn) {
      sqlite.exec('BEGIN')
      try {
        const result = fn()
        sqlite.exec('COMMIT')
        return result
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
    close: () => sqlite.close(),
  }
  migrate(sqlite, migrations)
  return db
}

function migrate(sqlite: DatabaseSync, migrations: string[]): void {
  const { user_version: current } = sqlite.prepare('PRAGMA user_version').get() as { user_version: number }
  for (let version = current; version < migrations.length; version++) {
    sqlite.exec('BEGIN')
    try {
      sqlite.exec(migrations[version]!)
      sqlite.exec(`PRAGMA user_version = ${version + 1}`)
      sqlite.exec('COMMIT')
    } catch (error) {
      sqlite.exec('ROLLBACK')
      throw error
    }
  }
}
