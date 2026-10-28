import type { Database, Row } from '@gouda/server/db.ts'
import type { SourceItem, SourceItemKey, SourceLink } from '../contract.ts'

const link = (row: Row): SourceLink => ({
  worktreeId: String(row.worktree_id),
  provider: String(row.provider),
  connectionId: String(row.connection_id),
  identifier: String(row.identifier),
  title: String(row.title),
  url: String(row.url),
  linkedAt: Number(row.linked_at),
})

/** Which items each worktree is linked to. They stay while a worktree is archived and go when it's deleted. */
export class LinkStore {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  list(worktreeId: string): SourceLink[] {
    return this.#db.all('SELECT * FROM links WHERE worktree_id = ? ORDER BY linked_at, rowid', worktreeId).map(link)
  }

  /** Every worktree's links. */
  all(): SourceLink[] {
    return this.#db.all('SELECT * FROM links ORDER BY linked_at, rowid').map(link)
  }

  /** The worktrees linked to the item. */
  holders(key: SourceItemKey): string[] {
    return this.#db
      .all('SELECT worktree_id FROM links WHERE provider = ? AND connection_id = ? AND identifier = ? ORDER BY linked_at, rowid', key.provider, key.connectionId, key.identifier)
      .map((row) => String(row.worktree_id))
  }

  /** Links the item, keeping when it was first linked. */
  link(worktreeId: string, item: SourceItem, now = Date.now()): void {
    this.#db.run(
      `INSERT INTO links (worktree_id, provider, connection_id, identifier, title, url, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (worktree_id, provider, connection_id, identifier) DO UPDATE SET title = excluded.title, url = excluded.url`,
      worktreeId, item.provider, item.connectionId, item.identifier, item.title, item.url, now,
    )
  }

  unlink(worktreeId: string, key: SourceItemKey): void {
    this.#db.run('DELETE FROM links WHERE worktree_id = ? AND provider = ? AND connection_id = ? AND identifier = ?', worktreeId, key.provider, key.connectionId, key.identifier)
  }

  /** Whether the worktree was looked at for the item, which happens once so an item unlinked from it stays unlinked. */
  checked(worktreeId: string, provider: string, identifier: string): boolean {
    return this.#db.get('SELECT 1 FROM issue_checks WHERE worktree_id = ? AND provider = ? AND identifier = ?', worktreeId, provider, identifier) != null
  }

  check(worktreeId: string, provider: string, identifier: string): void {
    this.#db.run('INSERT OR IGNORE INTO issue_checks (worktree_id, provider, identifier) VALUES (?, ?, ?)', worktreeId, provider, identifier)
  }

  /** Carries the branches looked at once per branch over as the items each named, by `refsIn`, so unlinking them still sticks. */
  carryBranchChecks(refsIn: (branch: string) => Array<{ provider: string; identifier: string }>): void {
    this.#db.transaction(() => {
      for (const row of this.#db.all<{ worktree_id: string; branch: string }>('SELECT worktree_id, branch FROM branch_checks')) {
        for (const { provider, identifier } of refsIn(row.branch)) this.check(row.worktree_id, provider, identifier)
      }
      this.#db.run('DELETE FROM branch_checks')
    })
  }

  forgetWorktree(worktreeId: string): void {
    this.#db.run('DELETE FROM links WHERE worktree_id = ?', worktreeId)
    this.#db.run('DELETE FROM issue_checks WHERE worktree_id = ?', worktreeId)
  }

  forgetConnection(connectionId: string): void {
    this.#db.run('DELETE FROM links WHERE connection_id = ?', connectionId)
  }
}
