import { openDatabase, type Database } from '@gouda/server/db.ts'

// Append-only, like the service's own list. Mirror rows are keyed by `repo` (lower-case owner/name)
// and pull number, and child rows keep GitHub's order in `position`.
const MIGRATIONS = [
  `CREATE TABLE account (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    token TEXT NOT NULL,
    login TEXT NOT NULL,
    avatar_url TEXT,
    scopes TEXT NOT NULL,
    connected_at INTEGER NOT NULL
  )`,
  `CREATE TABLE pull_requests (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    state TEXT NOT NULL,
    draft INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    head_sha TEXT,
    head_ref TEXT,
    base_ref TEXT,
    author TEXT,
    updated_at INTEGER,
    mergeable TEXT,
    merge_state_status TEXT,
    auto_merge_enabled INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  );
  CREATE TABLE pr_labels (repo TEXT NOT NULL, number INTEGER NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL, color TEXT);
  CREATE TABLE pr_reviews (repo TEXT NOT NULL, number INTEGER NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, author TEXT, state TEXT, body TEXT, submitted_at INTEGER);
  CREATE TABLE pr_review_requests (repo TEXT NOT NULL, number INTEGER NOT NULL, position INTEGER NOT NULL, login TEXT NOT NULL);
  CREATE TABLE pr_comments (repo TEXT NOT NULL, number INTEGER NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, author TEXT, body TEXT, created_at INTEGER);
  CREATE TABLE pr_commits (repo TEXT NOT NULL, number INTEGER NOT NULL, position INTEGER NOT NULL, sha TEXT NOT NULL, message TEXT NOT NULL, author TEXT, author_login TEXT, committed_at INTEGER);
  CREATE TABLE pr_threads (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    position INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    comment_id TEXT NOT NULL,
    database_id INTEGER,
    path TEXT,
    line INTEGER,
    side TEXT,
    resolved INTEGER NOT NULL,
    author TEXT,
    body TEXT,
    created_at INTEGER
  );
  CREATE TABLE pr_checks (repo TEXT NOT NULL, number INTEGER NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL, status TEXT, url TEXT, run_id INTEGER);
  CREATE INDEX pr_labels_pull ON pr_labels(repo, number);
  CREATE INDEX pr_reviews_pull ON pr_reviews(repo, number);
  CREATE INDEX pr_review_requests_pull ON pr_review_requests(repo, number);
  CREATE INDEX pr_comments_pull ON pr_comments(repo, number);
  CREATE INDEX pr_commits_pull ON pr_commits(repo, number);
  CREATE INDEX pr_threads_pull ON pr_threads(repo, number);
  CREATE INDEX pr_checks_pull ON pr_checks(repo, number);
  CREATE TABLE sync_state (
    resource TEXT PRIMARY KEY,
    etag TEXT,
    fetched_at INTEGER NOT NULL,
    completeness TEXT
  );`,
  `CREATE TABLE pr_files (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    position INTEGER NOT NULL,
    path TEXT NOT NULL,
    status TEXT,
    additions INTEGER,
    deletions INTEGER,
    sha TEXT,
    patch_key TEXT
  );
  CREATE INDEX pr_files_pull ON pr_files(repo, number);
  CREATE TABLE viewed_files (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    path TEXT NOT NULL,
    viewed_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number, path)
  );`,
  `ALTER TABLE pull_requests ADD COLUMN review_decision TEXT;`,
  `ALTER TABLE pull_requests ADD COLUMN body_md TEXT;
  ALTER TABLE pull_requests ADD COLUMN last_edited_at INTEGER;`,
  `CREATE TABLE pr_team_requests (repo TEXT NOT NULL, number INTEGER NOT NULL, position INTEGER NOT NULL, slug TEXT NOT NULL, name TEXT);
  CREATE INDEX pr_team_requests_pull ON pr_team_requests(repo, number);
  CREATE TABLE pending_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    login TEXT NOT NULL,
    path TEXT NOT NULL,
    line INTEGER NOT NULL,
    side TEXT NOT NULL,
    start_line INTEGER,
    start_side TEXT,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX pending_comments_pull ON pending_comments(repo, number, login);`,
  `CREATE TABLE pr_list (repo TEXT PRIMARY KEY, pulls TEXT NOT NULL);`,
  `ALTER TABLE pr_list ADD COLUMN open_after TEXT;`,
  `CREATE TABLE stack_measure_settings (project_id TEXT PRIMARY KEY, settings TEXT NOT NULL);
  CREATE TABLE stack_measure_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, stack_id TEXT NOT NULL, started_at INTEGER NOT NULL, run TEXT NOT NULL);
  CREATE INDEX stack_measure_runs_stack ON stack_measure_runs(project_id, stack_id, started_at);`,
  `CREATE TABLE pull_views (id TEXT PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL, query TEXT NOT NULL);
  INSERT INTO pull_views (id, position, name, query) VALUES
    ('mine', 0, 'Mine', 'author:@me'),
    ('review-requested', 1, 'Review requested', 'review-requested:@me'),
    ('mentioned', 2, 'Mentioned', 'mentions:@me'),
    ('needs-review', 3, 'Needs a review', 'no:assignee draft:false review:none');`,
  `CREATE TABLE review_guides (
    worktree_id TEXT PRIMARY KEY,
    pull_number INTEGER NOT NULL,
    base_ref TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    status TEXT NOT NULL,
    guide TEXT,
    error TEXT,
    session_id TEXT,
    progress TEXT,
    cost_usd REAL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE pr_links (worktree_id TEXT PRIMARY KEY, pull TEXT NOT NULL, link TEXT NOT NULL);
  CREATE TABLE signed_out (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)`,
]

export const openGitHubDatabase = (dataDir: string): Database => openDatabase(dataDir, 'github.sqlite', MIGRATIONS)
