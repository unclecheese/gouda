export type ConnectionStatus = 'connected' | 'needs-auth'

/** An account at a source, such as one Linear workspace. Its key never leaves the service. */
export type SourceConnection = {
  id: string
  provider: string
  /** Such as `Linear · Acme`. */
  label: string
  /** Who the key belongs to, as the source names them. */
  account: string
  /** `needs-auth` once the source turns the key down, until a test passes or the key is replaced. */
  status: ConnectionStatus
  createdAt: number
}

/** One thing a source's connect form asks for. */
export type SourceField = { id: string; label: string; placeholder?: string; secret?: boolean }

/** A source Gouda can connect, and its connect form. */
export type SourceProviderInfo = {
  id: string
  label: string
  fields: SourceField[]
  /** Where to find the key. */
  hint: string
  /** One connection is one project at the source, so a Gouda project maps the connection whole rather than picking its scopes. */
  wholeConnection?: boolean
}

/** A team or project at a source that a Gouda project can show items from. */
export type SourceScope = { id: string; label: string }

/**
 * An issue or error in a source's list. Identifiers repeat across workspaces, so the connection is part
 * of its key. `summary` is the provider's own shape, which its renderer reads.
 */
export type SourceItem<Summary = unknown> = {
  provider: string
  connectionId: string
  identifier: string
  title: string
  url: string
  summary: Summary
}

/** Which item is meant, across every source and workspace. */
export type SourceItemKey = { provider: string; connectionId: string; identifier: string }

export const sameItem = (a: SourceItemKey | null | undefined, b: SourceItemKey): boolean =>
  !!a && a.provider === b.provider && a.connectionId === b.connectionId && a.identifier === b.identifier

/** One item read in full, in the provider's own shape, beside its summary. */
export type SourceDetail<Detail = unknown, Summary = unknown> = SourceItem<Summary> & { detail: Detail }

/** Why reading an item again failed. */
export type SourceStale = { error: string; message: string }

/**
 * An item's detail as Gouda last read it, and when. `stale` says why reading it again just failed, when
 * this is the copy kept from before.
 */
export type CachedSourceDetail<Detail = unknown, Summary = unknown> = SourceDetail<Detail, Summary> & {
  fetchedAt: number
  stale: SourceStale | null
}

/** A comment to post on an item, or with `parentId`, a reply to one of its comments. */
export type SourceCommentRequest = { body: string; parentId?: string }

/**
 * A change to an item. `assignee` is `me` for whoever connected the source, or `none` to unassign it. `state` is a
 * state type, such as `started`, which leaves an item already in a state of that type where it is, or a state's name.
 */
export type SourceUpdate = { assignee?: 'me' | 'none'; state?: string }

/** Who an item is assigned to and the state it's in, once it's changed. */
export type SourceUpdated = { assignee: string | null; state: string | null }

/** How a worktree started from an item is named and branched, and what Claude is first told to do there. */
export type SourceSeed = { name: string; branch: string; prompt: string }

/** An item linked to a worktree, such as the one it was started from. A worktree can link several. */
export type SourceLink = SourceItemKey & { worktreeId: string; title: string; url: string; linkedAt: number }

/**
 * How a project finds the issues its worktrees are for, so each is linked to them: where to look, and what an issue's
 * identifier looks like there. `pattern` is a regular expression, matched without regard to case, whose first group is
 * the identifier when it has one; null looks for each source's own, such as Linear's ENG-42.
 */
export type IssueDetection = { pattern: string | null; branch: boolean; title: boolean; description: boolean }
export const DEFAULT_ISSUE_DETECTION: IssueDetection = { pattern: null, branch: true, title: true, description: false }

/** Published on `sources:links` when a worktree's links change. */
export type SourceLinksChanged = { worktreeId: string; links: SourceLink[] }

/** Published on `sources:items` when linked items are read again in the background: each one as it now reads. */
export type SourceItemsChanged = { items: SourceItem[] }

/** One team or project of a connection's that a Gouda project shows items from. */
export type ProjectSource = { connectionId: string; scopeId: string }

/** Published on `sources:projects` when a project's mapping changes. */
export type ProjectSourcesChanged = { projectId: string; sources: ProjectSource[] }

/** A connection that couldn't list its items, and why. */
export type SourceFailure = { connectionId: string; error: string; message: string }

/** A project's items from one source, from every connection it maps that answered. */
export type SourceItemList = { items: SourceItem[]; failures: SourceFailure[] }

/**
 * A saved view of one provider's items in the Issues section: a name, and search terms in the provider's own syntax,
 * which go before what's typed in the search box. `GET` and `PUT /v1/sources/views`, and `sources:views` on a change.
 */
export type IssueView = { id: string; provider: string; name: string; query: string }
export const ISSUE_VIEW_QUERY_MAX = 300
