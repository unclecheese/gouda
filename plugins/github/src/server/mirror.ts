import type { SQLInputValue } from 'node:sqlite'
import type { Database, Row } from '@gouda/server/db.ts'
import type { Comment, FilesCompleteness, Label, PullDetail, PullText, RequestedReviewers, Team, Thread } from '../contract.ts'
import type { PullComposite } from './pr-fetch.ts'

const ms = (s: string | null) => (s ? Date.parse(s) : null)

/** What a write needs to know about a mirrored pull before it calls GitHub. */
export type MirroredFile = { path: string; status: string | null; additions: number | null; deletions: number | null; sha: string | null; patchKey: string | null; viewed: boolean }

export type PullRef = { nodeId: string; headSha: string | null; state: string; draft: boolean; autoMergeEnabled: boolean }

const CHILD_TABLES = ['pr_labels', 'pr_reviews', 'pr_review_requests', 'pr_team_requests', 'pr_comments', 'pr_commits', 'pr_threads', 'pr_checks'] as const

const checkSignature = (rows: Array<{ name: string; status: string | null }>) =>
  rows.map((r) => `${r.name}=${r.status ?? ''}`).sort().join('\n')

/** The local copy of pull request detail, in the github plugin's own database. */
export class PrMirror {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  fetchedAt(resource: string): number | null {
    return this.#db.get<{ fetched_at: number }>('SELECT fetched_at FROM sync_state WHERE resource = ?', resource)?.fetched_at ?? null
  }

  /** Marks a resource stale, so the next read refreshes it. */
  invalidate(resource: string): void {
    this.#db.run('UPDATE sync_state SET fetched_at = 0 WHERE resource = ?', resource)
  }

  #touch(resource: string, now: number): void {
    this.#db.run(
      'INSERT INTO sync_state (resource, fetched_at) VALUES (?, ?) ON CONFLICT (resource) DO UPDATE SET fetched_at = excluded.fetched_at',
      resource, now,
    )
  }

  /** Swaps one pull's detail in, all at once. Says whether any check's status differs from before. */
  write(repo: string, number: number, pr: PullComposite, resource: string, now: number): { checksChanged: boolean } {
    const checks = [...new Map(pr.checks.map((ctx) => {
      const row = ctx.__typename === 'CheckRun'
        ? { name: ctx.name, status: ctx.conclusion ?? ctx.status, url: ctx.detailsUrl, runId: ctx.checkSuite?.workflowRun?.databaseId ?? null }
        : { name: ctx.context, status: ctx.state, url: ctx.targetUrl, runId: null }
      return [row.name, row] as const
    })).values()]
    const before = this.#db.all<{ name: string; status: string | null }>('SELECT name, status FROM pr_checks WHERE repo = ? AND number = ?', repo, number)
    const checksChanged = checkSignature(before) !== checkSignature(checks)
    const insert = (table: string, columns: string[], rows: SQLInputValue[][]) => {
      const sql = `INSERT INTO ${table} (repo, number, position, ${columns.join(', ')}) VALUES (${['?', '?', '?', ...columns.map(() => '?')].join(', ')})`
      rows.forEach((values, position) => this.#db.run(sql, repo, number, position, ...values))
    }
    this.#db.transaction(() => {
      this.#db.run(
        `INSERT INTO pull_requests (repo, number, node_id, state, draft, title, body, body_md, last_edited_at, head_sha, head_ref, base_ref, author, updated_at, mergeable, merge_state_status, review_decision, auto_merge_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, number) DO UPDATE SET node_id = excluded.node_id, state = excluded.state, draft = excluded.draft, title = excluded.title,
           body = excluded.body, body_md = excluded.body_md, last_edited_at = excluded.last_edited_at, head_sha = excluded.head_sha, head_ref = excluded.head_ref, base_ref = excluded.base_ref, author = excluded.author,
           updated_at = excluded.updated_at, mergeable = excluded.mergeable, merge_state_status = excluded.merge_state_status, review_decision = excluded.review_decision,
           auto_merge_enabled = excluded.auto_merge_enabled`,
        repo, number, pr.id, pr.state.toLowerCase(), pr.isDraft ? 1 : 0, pr.title, pr.bodyHTML, pr.body ?? null, ms(pr.lastEditedAt ?? null), pr.headRefOid, pr.headRefName, pr.baseRefName,
        pr.author?.login ?? null, ms(pr.updatedAt), pr.mergeable ?? null, pr.mergeStateStatus ?? null, pr.reviewDecision ?? null, pr.autoMergeRequest ? 1 : 0,
      )
      for (const table of CHILD_TABLES) this.#db.run(`DELETE FROM ${table} WHERE repo = ? AND number = ?`, repo, number)
      insert('pr_labels', ['name', 'color'], pr.labels.map((l) => [l.name, l.color]))
      insert('pr_reviews', ['id', 'author', 'state', 'body', 'submitted_at'], pr.reviews.map((r) => [r.id, r.author?.login ?? null, r.state, r.bodyHTML, ms(r.submittedAt)]))
      const requested = [...new Set(pr.reviewRequests.map((r) => r.requestedReviewer?.login).filter((login): login is string => !!login))]
      insert('pr_review_requests', ['login'], requested.map((login) => [login]))
      const teams = new Map(pr.reviewRequests.flatMap((r) => (r.requestedReviewer?.slug ? [[r.requestedReviewer.slug, r.requestedReviewer.name ?? null] as const] : [])))
      insert('pr_team_requests', ['slug', 'name'], [...teams].map(([slug, name]) => [slug, name]))
      insert('pr_comments', ['id', 'author', 'body', 'created_at'], pr.comments.map((c) => [c.id, c.author?.login ?? null, c.bodyHTML, ms(c.createdAt)]))
      insert('pr_commits', ['sha', 'message', 'author', 'author_login', 'committed_at'], pr.commits.map(({ commit }) => [
        commit.oid, commit.messageHeadline, commit.author?.name ?? commit.author?.user?.login ?? null, commit.author?.user?.login ?? null, ms(commit.committedDate),
      ]))
      insert('pr_threads', ['thread_id', 'comment_id', 'database_id', 'path', 'line', 'side', 'resolved', 'author', 'body', 'created_at'], pr.threads.flatMap((t) =>
        t.comments.map((c) => [t.id, c.id, c.databaseId, t.path, t.line, t.diffSide, t.isResolved ? 1 : 0, c.author?.login ?? null, c.bodyHTML, ms(c.createdAt)])))
      insert('pr_checks', ['name', 'status', 'url', 'run_id'], checks.map((c) => [c.name, c.status, c.url, c.runId]))
      this.#touch(resource, now)
    })
    return { checksChanged }
  }

  /** Swaps one pull's file list in, all at once, with how complete GitHub said it was. */
  writeFiles(repo: string, number: number, files: Omit<MirroredFile, 'viewed'>[], completeness: FilesCompleteness, resource: string, now: number): void {
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM pr_files WHERE repo = ? AND number = ?', repo, number)
      files.forEach((f, position) => this.#db.run(
        'INSERT INTO pr_files (repo, number, position, path, status, additions, deletions, sha, patch_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        repo, number, position, f.path, f.status, f.additions, f.deletions, f.sha, f.patchKey,
      ))
      this.#touch(resource, now)
      this.#db.run('UPDATE sync_state SET completeness = ? WHERE resource = ?', JSON.stringify(completeness), resource)
    })
  }

  files(repo: string, number: number, resource: string): { files: MirroredFile[]; completeness: FilesCompleteness } | null {
    const state = this.#db.get<{ completeness: string | null }>('SELECT completeness FROM sync_state WHERE resource = ?', resource)
    if (!state) return null
    const rows = this.#db.all(
      `SELECT f.*, (v.path IS NOT NULL) AS viewed FROM pr_files f
       LEFT JOIN viewed_files v ON v.repo = f.repo AND v.number = f.number AND v.path = f.path
       WHERE f.repo = ? AND f.number = ? ORDER BY f.position`,
      repo, number,
    )
    return { files: rows.map(toFile), completeness: state.completeness ? JSON.parse(state.completeness) : { kind: 'complete' } }
  }

  /** Marks a file viewed or not, for this machine only. Says whether that changed anything. */
  setViewed(repo: string, number: number, path: string, viewed: boolean, now: number): boolean {
    const had = this.#db.get('SELECT 1 FROM viewed_files WHERE repo = ? AND number = ? AND path = ?', repo, number, path) != null
    if (viewed && !had) this.#db.run('INSERT INTO viewed_files (repo, number, path, viewed_at) VALUES (?, ?, ?, ?)', repo, number, path, now)
    if (!viewed && had) this.#db.run('DELETE FROM viewed_files WHERE repo = ? AND number = ? AND path = ?', repo, number, path)
    return viewed !== had
  }

  ref(repo: string, number: number): PullRef | null {
    const row = this.#db.get('SELECT node_id, head_sha, state, draft, auto_merge_enabled FROM pull_requests WHERE repo = ? AND number = ?', repo, number)
    if (!row) return null
    return {
      nodeId: row.node_id as string,
      headSha: (row.head_sha as string | null) ?? null,
      state: row.state as string,
      draft: row.draft === 1,
      autoMergeEnabled: row.auto_merge_enabled === 1,
    }
  }

  /** The pull's title and description as written, without reading the rest of it. */
  text(repo: string, number: number): { title: string; body: string | null } | null {
    const row = this.#db.get<{ title: string; body_md: string | null }>('SELECT title, body_md FROM pull_requests WHERE repo = ? AND number = ?', repo, number)
    return row ? { title: row.title, body: row.body_md } : null
  }

  read(repo: string, number: number): PullDetail | null {
    const p = this.#db.get('SELECT * FROM pull_requests WHERE repo = ? AND number = ?', repo, number)
    if (!p) return null
    const rows = (table: string) => this.#db.all(`SELECT * FROM ${table} WHERE repo = ? AND number = ? ORDER BY position`, repo, number)
    const threads = new Map<string, Thread>()
    for (const row of rows('pr_threads')) {
      const id = row.thread_id as string
      if (!threads.has(id)) {
        threads.set(id, { threadId: id, path: str(row.path), line: num(row.line), side: str(row.side), resolved: row.resolved === 1, comments: [] })
      }
      threads.get(id)!.comments.push({ id: row.comment_id as string, databaseId: num(row.database_id), author: str(row.author), body: str(row.body), createdAt: num(row.created_at) })
    }
    return {
      pull: {
        number,
        title: p.title as string,
        body: str(p.body_md),
        bodyHtml: str(p.body),
        lastEditedAt: num(p.last_edited_at),
        state: p.state as string,
        draft: p.draft === 1,
        author: str(p.author),
        headSha: str(p.head_sha),
        headRef: str(p.head_ref),
        baseRef: str(p.base_ref),
        updatedAt: num(p.updated_at),
        mergeable: str(p.mergeable),
        mergeStateStatus: str(p.merge_state_status),
        reviewDecision: str(p.review_decision),
        autoMergeEnabled: p.auto_merge_enabled === 1,
      },
      labels: rows('pr_labels').map((r) => ({ name: r.name as string, color: str(r.color) })),
      reviews: rows('pr_reviews').map((r) => ({ id: r.id as string, author: str(r.author), state: str(r.state), body: str(r.body), submittedAt: num(r.submitted_at) })),
      requestedReviewers: rows('pr_review_requests').map((r) => r.login as string),
      requestedTeams: rows('pr_team_requests').map(toTeam),
      comments: rows('pr_comments').map(toComment),
      commits: rows('pr_commits').map((r) => ({ sha: r.sha as string, message: r.message as string, author: str(r.author), authorLogin: str(r.author_login), committedAt: num(r.committed_at) })),
      checks: rows('pr_checks').map((r) => ({ name: r.name as string, status: str(r.status), url: str(r.url), runId: num(r.run_id) })),
      threads: [...threads.values()],
    }
  }

  /** Applies a change GitHub has accepted, so a read before the next refresh shows it. Says whether anything changed. */
  update(repo: string, number: number, patch: { state?: string; draft?: boolean; autoMergeEnabled?: boolean }): boolean {
    const before = this.ref(repo, number)
    if (!before) return false
    const next = { state: patch.state ?? before.state, draft: patch.draft ?? before.draft, autoMergeEnabled: patch.autoMergeEnabled ?? before.autoMergeEnabled }
    this.#db.run('UPDATE pull_requests SET state = ?, draft = ?, auto_merge_enabled = ? WHERE repo = ? AND number = ?',
      next.state, next.draft ? 1 : 0, next.autoMergeEnabled ? 1 : 0, repo, number)
    return next.state !== before.state || next.draft !== before.draft || next.autoMergeEnabled !== before.autoMergeEnabled
  }

  /** Applies a title and description GitHub has accepted. */
  updateText(repo: string, number: number, text: PullText & { bodyHtml: string | null }): void {
    this.#db.run('UPDATE pull_requests SET title = ?, body_md = ?, body = ? WHERE repo = ? AND number = ?', text.title, text.body, text.bodyHtml, repo, number)
  }

  setThreadResolved(repo: string, number: number, threadId: string, resolved: boolean): void {
    this.#db.run('UPDATE pr_threads SET resolved = ? WHERE repo = ? AND number = ? AND thread_id = ?', resolved ? 1 : 0, repo, number, threadId)
  }

  /** Where a mirrored review thread sits, by its id alone, or null when no mirrored pull has it. */
  threadPlace(threadId: string): { path: string | null; line: number | null } | null {
    return this.#db.get<{ path: string | null; line: number | null }>('SELECT path, line FROM pr_threads WHERE thread_id = ? LIMIT 1', threadId) ?? null
  }

  /** The newest comment goes after every mirrored one until the next refresh re-reads GitHub's order. */
  addComment(repo: string, number: number, comment: Comment): void {
    const last = this.#db.get<{ n: number | null }>('SELECT MAX(position) AS n FROM pr_comments WHERE repo = ? AND number = ?', repo, number)?.n ?? -1
    this.#db.run('INSERT INTO pr_comments (repo, number, position, id, author, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      repo, number, last + 1, comment.id, comment.author, comment.body, comment.createdAt)
  }

  /** Replaces the labels with GitHub's answer. Says whether they changed. */
  replaceLabels(repo: string, number: number, labels: Label[]): boolean {
    const before = this.read(repo, number)?.labels ?? []
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM pr_labels WHERE repo = ? AND number = ?', repo, number)
      labels.forEach((l, position) => this.#db.run('INSERT INTO pr_labels (repo, number, position, name, color) VALUES (?, ?, ?, ?, ?)', repo, number, position, l.name, l.color))
    })
    const key = (list: Label[]) => list.map((l) => `${l.name}\0${l.color ?? ''}`).sort().join('\n')
    return key(before) !== key(labels)
  }

  /** Replaces the requested reviewers and teams with GitHub's answer. Says whether they changed. */
  replaceReviewers(repo: string, number: number, { reviewers, teams }: RequestedReviewers): boolean {
    const before = this.read(repo, number)
    const key = (logins: string[], teams: Team[]) => [...logins, ...teams.map((t) => `@${t.slug}`)].sort().join('\n')
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM pr_review_requests WHERE repo = ? AND number = ?', repo, number)
      this.#db.run('DELETE FROM pr_team_requests WHERE repo = ? AND number = ?', repo, number)
      reviewers.forEach((login, position) => this.#db.run('INSERT INTO pr_review_requests (repo, number, position, login) VALUES (?, ?, ?, ?)', repo, number, position, login))
      teams.forEach((team, position) => this.#db.run('INSERT INTO pr_team_requests (repo, number, position, slug, name) VALUES (?, ?, ?, ?, ?)', repo, number, position, team.slug, team.name))
    })
    return key(before?.requestedReviewers ?? [], before?.requestedTeams ?? []) !== key(reviewers, teams)
  }
}

const toFile = (r: Row): MirroredFile => ({
  path: r.path as string,
  status: str(r.status),
  additions: num(r.additions),
  deletions: num(r.deletions),
  sha: str(r.sha),
  patchKey: str(r.patch_key),
  viewed: r.viewed === 1,
})

const str = (v: unknown) => (v == null ? null : String(v))
const num = (v: unknown) => (v == null ? null : Number(v))
const toTeam = (r: Row): Team => ({ slug: r.slug as string, name: str(r.name) ?? (r.slug as string) })
const toComment = (r: Row): Comment => ({ id: r.id as string, author: str(r.author), body: str(r.body), createdAt: num(r.created_at) })
