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
  `CREATE TABLE project_sources (
    project_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    PRIMARY KEY (project_id, connection_id, scope_id)
  );
  CREATE TABLE items (
    provider TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    identifier TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    detail_json TEXT,
    list_fetched_at INTEGER,
    detail_fetched_at INTEGER,
    PRIMARY KEY (provider, connection_id, identifier)
  )`,
  `CREATE TABLE links (
    worktree_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    identifier TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    linked_at INTEGER NOT NULL,
    PRIMARY KEY (worktree_id, provider, connection_id, identifier)
  )`,
  `CREATE TABLE branch_checks (
    worktree_id TEXT NOT NULL,
    branch TEXT NOT NULL,
    PRIMARY KEY (worktree_id, branch)
  )`,
  `CREATE TABLE issue_checks (
    worktree_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    identifier TEXT NOT NULL,
    PRIMARY KEY (worktree_id, provider, identifier)
  );
  CREATE TABLE issue_detection (
    project_id TEXT PRIMARY KEY,
    pattern TEXT,
    branch INTEGER NOT NULL,
    title INTEGER NOT NULL,
    description INTEGER NOT NULL
  )`,
  `CREATE TABLE issue_views (id TEXT PRIMARY KEY, position INTEGER NOT NULL, provider TEXT NOT NULL, name TEXT NOT NULL, query TEXT NOT NULL);
  INSERT INTO issue_views (id, position, provider, name, query) VALUES
    ('linear-mine', 0, 'linear', 'Assigned to me', 'assignee:@me'),
    ('linear-cycle', 1, 'linear', 'Current cycle', 'cycle:current'),
    ('linear-unassigned', 2, 'linear', 'Unassigned', 'no:assignee');`,
]

export const openSourcesDatabase = (dataDir: string): Database => openDatabase(dataDir, 'sources.sqlite', MIGRATIONS)
