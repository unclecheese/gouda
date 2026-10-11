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

/** One item read in full, in the provider's own shape. */
export type SourceDetail<Detail = unknown> = Omit<SourceItem, 'summary'> & { detail: Detail }
