import type { Database, Row } from '@gouda/server/db.ts'
import type { PendingComment } from '../contract.ts'
import type { AccountStore } from './account.ts'
import { failure } from './errors.ts'
import type { PullKey } from './writes.ts'

export type NewPendingComment = Omit<PendingComment, 'id' | 'createdAt'>

/**
 * The line comments the connected account is holding for its next review of each pull request.
 * They live in Gouda, never as a pending review on GitHub, so github.com shows nothing until the
 * review is submitted.
 */
export class PendingComments {
  readonly #db: Database
  readonly #accounts: AccountStore
  readonly #now: () => number

  constructor(db: Database, accounts: AccountStore, now: () => number) {
    this.#db = db
    this.#accounts = accounts
    this.#now = now
  }

  #login(): string {
    const account = this.#accounts.account()
    if (!account.connected) throw failure(401, 'reauth')
    return account.login
  }

  list({ repo, number }: PullKey): PendingComment[] {
    return this.#db.all('SELECT * FROM pending_comments WHERE repo = ? AND number = ? AND login = ? ORDER BY created_at, id', repo, number, this.#login()).map(toPending)
  }

  add({ repo, number }: PullKey, comment: NewPendingComment): PendingComment {
    const createdAt = this.#now()
    const row = this.#db.get<{ id: number }>(
      'INSERT INTO pending_comments (repo, number, login, path, line, side, start_line, start_side, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
      repo, number, this.#login(), comment.path, comment.line, comment.side, comment.startLine, comment.startSide, comment.body, createdAt,
    )
    return { id: Number(row!.id), ...comment, createdAt }
  }

  /** Discards the comments with these ids, leaving any added since they were read. */
  remove({ repo, number }: PullKey, ids: number[]): void {
    const login = this.#login()
    this.#db.transaction(() => {
      for (const id of ids) this.#db.run('DELETE FROM pending_comments WHERE id = ? AND repo = ? AND number = ? AND login = ?', id, repo, number, login)
    })
  }
}

const toPending = (r: Row): PendingComment => ({
  id: Number(r.id),
  path: r.path as string,
  line: Number(r.line),
  side: r.side as PendingComment['side'],
  startLine: r.start_line == null ? null : Number(r.start_line),
  startSide: (r.start_side as PendingComment['startSide']) ?? null,
  body: r.body as string,
  createdAt: Number(r.created_at),
})
