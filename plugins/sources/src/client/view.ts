import type { JSX } from 'solid-js'
import type { CachedSourceDetail, SourceDetail, SourceItem } from '../contract.ts'

/** What a provider's detail is drawn with, under the header the section draws. */
export type SourceDetailProps = {
  item: CachedSourceDetail
  /** Posts a comment, or a reply under `parentId`. False when it failed, which `postFailure` then says. */
  comment(body: string, parentId?: string): Promise<boolean>
  posting: boolean
  postFailure: string | null
  onOpen(url: string): void
  /** Opens another item of the same connection, such as a sub-issue. */
  onOpenItem(identifier: string): void
  /** Reads one piece of the item that isn't kept with it, such as one Rollbar occurrence. */
  readPart<T>(id: string): Promise<T>
}

/** An item that text points at by its URL, before Gouda knows which connection it's in. */
export type SourceRef = { identifier: string; url: string }

/** How a provider's items look in the Issues section. */
export type SourceView = {
  provider: string
  label: string
  /** Said when the mapped scopes have nothing active. */
  empty: string
  searchPlaceholder: string
  /** Whether "Ask Claude to start" begins ticked when a worktree is started from an item. */
  startsClaude: boolean
  /** One item's row. `workspace` names its connection when the list mixes several. */
  Row(props: { item: SourceItem; workspace: string | null }): JSX.Element
  /** The item's state, in the detail's header. */
  Status(props: { item: SourceDetail }): JSX.Element
  /** The item read in full. */
  Detail(props: SourceDetailProps): JSX.Element
  /** The items `text` links to, such as the issue URLs in a pull request's description. */
  refsIn?(text: string): SourceRef[]
  /** What the provider's search terms take, for one whose list saved views can narrow. */
  terms?: { hint: JSX.Element; example: string; nameExample: string }
}
