import { randomUUID } from 'node:crypto'
import type { Database, Row } from '@gouda/server/db.ts'
import { notFound } from '@gouda/server/http.ts'
import { decryptSecret, encryptSecret } from '@gouda/server/secrets.ts'
import type { ConnectionStatus, SourceConnection } from '../contract.ts'
import type { ValidatedKey } from './provider.ts'

const connection = (row: Row): SourceConnection => ({
  id: String(row.id),
  provider: String(row.provider),
  label: String(row.label),
  account: String(row.account),
  status: row.status as ConnectionStatus,
  createdAt: Number(row.created_at),
})

/** Every connected source account, each key encrypted under the data key. */
export class ConnectionStore {
  readonly #db: Database
  readonly #key: string

  constructor(db: Database, key: string) {
    this.#db = db
    this.#key = key
  }

  list(): SourceConnection[] {
    return this.#db.all('SELECT * FROM connections ORDER BY created_at, rowid').map(connection)
  }

  get(id: string): SourceConnection {
    const row = this.#db.get('SELECT * FROM connections WHERE id = ?', id)
    if (!row) throw notFound('Connection')
    return connection(row)
  }

  /** Null when the key can't be unsealed, such as under a different data key. */
  async secret(id: string): Promise<string | null> {
    const row = this.#db.get('SELECT secret FROM connections WHERE id = ?', id)
    if (!row) throw notFound('Connection')
    return decryptSecret(String(row.secret), this.#key)
  }

  async add(provider: string, key: ValidatedKey, now = Date.now()): Promise<SourceConnection> {
    const id = randomUUID()
    this.#db.run(
      'INSERT INTO connections (id, provider, label, account, secret, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, provider, key.label, key.account, await encryptSecret(key.secret, this.#key), 'connected', now,
    )
    return this.get(id)
  }

  /** Keeps a key the source just accepted, which also clears `needs-auth`. */
  async replace(id: string, key: ValidatedKey): Promise<SourceConnection> {
    const sealed = await encryptSecret(key.secret, this.#key)
    this.get(id)
    this.#db.run("UPDATE connections SET label = ?, account = ?, secret = ?, status = 'connected' WHERE id = ?", key.label, key.account, sealed, id)
    return this.get(id)
  }

  setStatus(id: string, status: ConnectionStatus): void {
    this.#db.run('UPDATE connections SET status = ? WHERE id = ?', status, id)
  }

  remove(id: string): void {
    this.get(id)
    this.#db.run('DELETE FROM connections WHERE id = ?', id)
  }
}
