import { HttpError } from '@gouda/server/http.ts'
import type { ContextItem } from '@gouda/plugin-agents/contract/context.ts'
import type { SourceDetail, SourceField, SourceItem, SourceProviderInfo, SourceScope, SourceSeed, SourceUpdate, SourceUpdated } from '../contract.ts'

/** A connection's key, lent to a provider for one call. */
export type OpenConnection = { id: string; secret: string }

/**
 * What a source says about a key it accepts. `secret` is what Gouda seals and lends back, and what fills
 * the connector's secret field when the key is checked again.
 */
export type ValidatedKey = { secret: string; label: string; account: string }

/** How a source connects: its form, and the check a key passes before Gouda keeps it. */
export type SourceConnector = Omit<SourceProviderInfo, 'fields'> & {
  /** The form's fields, the first being the secret one a stored key fills when it's checked again. */
  fields: [SourceField & { secret: true }, ...SourceField[]]
  /** Throws `needsAuth` when the source turns the key down. */
  validate(fields: Record<string, string>): Promise<ValidatedKey>
}

/**
 * A source of issues or errors, whose items carry summaries of type `S` and details of type `D`. Every call
 * is made with one connection; one that the source turns down throws `needsAuth`, which marks the connection.
 */
export type SourceProvider<S = unknown, D = unknown> = SourceConnector & {
  /** The teams or projects a Gouda project can show items from. */
  scopes(conn: OpenConnection): Promise<SourceScope[]>
  /** The active items in `scopes`, or with `query`, the items in them that match it. */
  list(conn: OpenConnection, scopes: string[], query?: string): Promise<SourceItem<S>[]>
  /** How a list from several connections is ordered. */
  compare(a: SourceItem<S>, b: SourceItem<S>): number
  /** The items assigned to whoever connected, for sources that have them. */
  mine?(conn: OpenConnection, scopes: string[]): Promise<SourceItem<S>[]>
  /** The items with these identifiers, wherever they are in the connection's workspace. Ones it has no such item for are left out. */
  lookup?(conn: OpenConnection, identifiers: string[]): Promise<SourceItem<S>[]>
  /**
   * The identifiers in `text` in the source's own form, such as `ENG-42` in Linear's branch `ada/eng-42-fix-login` or a
   * description's "Fixes ENG-42". A worktree whose branch or pull request names one the project's sources have is linked to it.
   */
  refsIn?(text: string): string[]
  /** The form of `identifier` the source names its item by, such as `ENG-42` for `eng-42`, so one item is cached once. */
  canonical(identifier: string): string
  /** One item read in full, or null when the source has no such item. */
  detail(conn: OpenConnection, identifier: string): Promise<SourceDetail<D, S> | null>
  /** How long a detail is served from the cache before it's read again. */
  detailTtlMs: number
  /** Whether `item` is in any of `scopes`, the teams or projects a Gouda project maps of its connection. */
  inScopes(item: SourceDetail<D, S>, scopes: string[]): boolean
  /** What Claude is told about `item` while it's linked to Claude's worktree. Text the user didn't write goes in `body`. */
  summarize(item: SourceDetail<D, S>): ContextItem
  /** How a worktree started from `item` is named and branched. A branch Gouda would refuse is derived from the name instead. */
  seed(item: SourceDetail<D, S>): SourceSeed
  /**
   * Posts a comment on `item`, read in full so the source's own id for it is at hand. Retrying with the
   * same `idempotencyKey` posts once.
   */
  comment?(conn: OpenConnection, item: SourceDetail<D, S>, comment: { body: string; parentId?: string; idempotencyKey: string }): Promise<void>
  /** Assigns `item` or moves it to another state, read in full so the source's own id for it is at hand. */
  update?(conn: OpenConnection, item: SourceDetail<D, S>, change: SourceUpdate): Promise<SourceUpdated>
  /** One piece of `item` too big to keep with it, such as one Rollbar occurrence, read when it's asked for. Null when the source has no such piece. */
  part?(conn: OpenConnection, item: SourceDetail<D, S>, id: string): Promise<unknown>
}

export const needsAuth = (message: string) => new HttpError(401, 'needs_auth', message)
