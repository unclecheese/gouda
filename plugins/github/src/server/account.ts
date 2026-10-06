import { openDatabase, type Database } from '@gouda/server/db.ts'
import type { GitHubAccount } from '../contract.ts'
import { decryptSecret, encryptSecret } from './secret-box.ts'

const MIGRATIONS = [
  `CREATE TABLE account (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    token TEXT NOT NULL,
    login TEXT NOT NULL,
    avatar_url TEXT,
    scopes TEXT NOT NULL,
    connected_at INTEGER NOT NULL
  )`,
]

/** The one connected GitHub account, its token encrypted under the data key. */
export class AccountStore {
  readonly #db: Database
  readonly #key: string

  constructor(dataDir: string, key: string) {
    this.#db = openDatabase(dataDir, 'github.sqlite', MIGRATIONS)
    this.#key = key
  }

  account(): GitHubAccount {
    const row = this.#db.get('SELECT login, avatar_url, scopes FROM account WHERE id = 1')
    if (!row) return { connected: false }
    return { connected: true, login: String(row.login), avatarUrl: (row.avatar_url as string | null) ?? null, scopes: JSON.parse(String(row.scopes)) }
  }

  async token(): Promise<string | null> {
    const row = this.#db.get('SELECT token FROM account WHERE id = 1')
    return row ? decryptSecret(String(row.token), this.#key) : null
  }

  async save(token: string, user: { login: string; avatarUrl: string | null; scopes: string[] }): Promise<void> {
    const sealed = await encryptSecret(token, this.#key)
    this.#db.run(
      `INSERT INTO account (id, token, login, avatar_url, scopes, connected_at) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET token = excluded.token, login = excluded.login, avatar_url = excluded.avatar_url, scopes = excluded.scopes, connected_at = excluded.connected_at`,
      sealed, user.login, user.avatarUrl, JSON.stringify(user.scopes), Date.now(),
    )
  }

  clear(): void {
    this.#db.run('DELETE FROM account')
  }

  close(): void {
    this.#db.close()
  }
}
