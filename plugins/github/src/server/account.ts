import type { Database } from '@gouda/server/db.ts'
import { decryptSecret, encryptSecret } from '@gouda/server/secrets.ts'
import type { GitHubAccount } from '../contract.ts'

/** The one connected GitHub account, its token encrypted under the data key. */
export class AccountStore {
  readonly #db: Database
  readonly #key: string

  constructor(db: Database, key: string) {
    this.#db = db
    this.#key = key
  }

  account(): GitHubAccount {
    const row = this.#db.get('SELECT login, avatar_url, scopes FROM account WHERE id = 1')
    if (!row) {
      const signedOut = this.#db.get<{ at: number }>('SELECT at FROM signed_out WHERE id = 1')
      return signedOut ? { connected: false, signedOutAt: Number(signedOut.at) } : { connected: false }
    }
    return { connected: true, login: String(row.login), avatarUrl: (row.avatar_url as string | null) ?? null, scopes: JSON.parse(String(row.scopes)) }
  }

  /** The connected account's login, or null when none is connected. */
  login(): string | null {
    const account = this.account()
    return account.connected ? account.login : null
  }

  async token(): Promise<string | null> {
    const row = this.#db.get('SELECT token FROM account WHERE id = 1')
    return row ? decryptSecret(String(row.token), this.#key) : null
  }

  async save(token: string, user: { login: string; avatarUrl: string | null; scopes: string[] }): Promise<void> {
    const sealed = await encryptSecret(token, this.#key)
    this.#db.transaction(() => {
      this.#db.run(
        `INSERT INTO account (id, token, login, avatar_url, scopes, connected_at) VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET token = excluded.token, login = excluded.login, avatar_url = excluded.avatar_url, scopes = excluded.scopes, connected_at = excluded.connected_at`,
        sealed, user.login, user.avatarUrl, JSON.stringify(user.scopes), Date.now(),
      )
      this.#db.run('DELETE FROM signed_out')
    })
  }

  /** Forgets the account, as the user asked. */
  clear(): void {
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM account')
      this.#db.run('DELETE FROM signed_out')
    })
  }

  /** Forgets the account GitHub turned down, noting when, so the app can say why it's signed out. */
  signOut(at: number): void {
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM account')
      this.#db.run('INSERT INTO signed_out (id, at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at', at)
    })
  }
}
