import type { ContextItem } from '@gouda/plugin-agents/contract/context.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { SourceDetail, SourceItem, SourceProviderInfo, SourceScope } from '../contract.ts'

/** A connection's key, lent to a provider for one call. */
export type OpenConnection = { id: string; secret: string }

/**
 * What a source says about a key it accepts. `secret` is what Gouda seals and lends back, and what fills
 * the connector's secret field when the key is checked again.
 */
export type ValidatedKey = { secret: string; label: string; account: string }

/** How a source connects: its form, and the check a key passes before Gouda keeps it. */
export type SourceConnector = SourceProviderInfo & {
  /** Throws `needsAuth` when the source turns the key down. */
  validate(fields: Record<string, string>): Promise<ValidatedKey>
}

/** What starting a worktree from an item begins with. */
export type WorktreeSeed = { name: string; branch: string; prompt: string }

/**
 * A source of issues or errors. Every call is made with one connection; one that the source turns down
 * throws `needsAuth`, which marks the connection.
 */
export type SourceProvider = SourceConnector & {
  /** How long a read detail is served before it's read again. */
  detailTtlMs: number
  scopes(conn: OpenConnection): Promise<SourceScope[]>
  list(conn: OpenConnection, scopes: string[], query?: string): Promise<SourceItem[]>
  /** The items assigned to whoever connected, for sources that have them. */
  mine?(conn: OpenConnection, scopes: string[]): Promise<SourceItem[]>
  /** Null when the connection has no such item. */
  detail(conn: OpenConnection, identifier: string): Promise<SourceDetail | null>
  summarize(detail: SourceDetail): ContextItem
  seed(item: SourceItem): WorktreeSeed
  /** Retrying with the same `idempotencyKey` posts once. */
  comment?(conn: OpenConnection, identifier: string, body: string, idempotencyKey: string): Promise<void>
}

export const needsAuth = (message: string) => new HttpError(401, 'needs_auth', message)
