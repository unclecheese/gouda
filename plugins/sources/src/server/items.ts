import type { Database } from '@gouda/server/db.ts'
import type { SourceItem } from '../contract.ts'

/** What Gouda last read of each item, keyed by connection because identifiers repeat across workspaces. */
export class ItemCache {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  keepSummaries(items: SourceItem[], now = Date.now()): void {
    this.#db.transaction(() => {
      for (const item of items) {
        this.#db.run(
          `INSERT INTO items (provider, connection_id, identifier, summary_json, list_fetched_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (provider, connection_id, identifier) DO UPDATE SET summary_json = excluded.summary_json, list_fetched_at = excluded.list_fetched_at`,
          item.provider, item.connectionId, item.identifier, JSON.stringify(item), now,
        )
      }
    })
  }

  forgetConnection(connectionId: string): void {
    this.#db.run('DELETE FROM items WHERE connection_id = ?', connectionId)
  }
}
