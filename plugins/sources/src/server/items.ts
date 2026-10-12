import type { Database } from '@gouda/server/db.ts'
import type { SourceDetail, SourceItem } from '../contract.ts'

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

  /** The item as last read in full, and when. */
  detail(key: { provider: string; connectionId: string; identifier: string }): { item: SourceDetail; fetchedAt: number } | null {
    const row = this.#db.get<{ detail_json: string | null; detail_fetched_at: number | null }>(
      'SELECT detail_json, detail_fetched_at FROM items WHERE provider = ? AND connection_id = ? AND identifier = ?',
      key.provider, key.connectionId, key.identifier,
    )
    if (!row?.detail_json) return null
    return { item: JSON.parse(row.detail_json) as SourceDetail, fetchedAt: Number(row.detail_fetched_at) }
  }

  /** Keeps an item read in full, and its summary beside it. */
  keepDetail(item: SourceDetail, now = Date.now()): void {
    const { detail: _detail, ...summary } = item
    this.#db.run(
      `INSERT INTO items (provider, connection_id, identifier, summary_json, detail_json, detail_fetched_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, connection_id, identifier) DO UPDATE SET
         summary_json = excluded.summary_json, detail_json = excluded.detail_json, detail_fetched_at = excluded.detail_fetched_at`,
      item.provider, item.connectionId, item.identifier, JSON.stringify(summary), JSON.stringify(item), now,
    )
  }

  forgetConnection(connectionId: string): void {
    this.#db.run('DELETE FROM items WHERE connection_id = ?', connectionId)
  }
}
