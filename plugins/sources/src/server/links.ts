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

  /** Whether the worktree was looked at for the items `branch` names, which happens once per branch so an unlinked item stays unlinked. */
  branchChecked(worktreeId: string, branch: string): boolean {
    return this.#db.get('SELECT 1 FROM branch_checks WHERE worktree_id = ? AND branch = ?', worktreeId, branch) != null
  }

  checkBranch(worktreeId: string, branch: string): void {
    this.#db.run('INSERT OR IGNORE INTO branch_checks (worktree_id, branch) VALUES (?, ?)', worktreeId, branch)
  }

  forgetWorktree(worktreeId: string): void {
    this.#db.run('DELETE FROM links WHERE worktree_id = ?', worktreeId)
    this.#db.run('DELETE FROM branch_checks WHERE worktree_id = ?', worktreeId)
  }

  forgetConnection(connectionId: string): void {
    this.#db.run('DELETE FROM links WHERE connection_id = ?', connectionId)
  }
}
