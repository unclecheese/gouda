import type { JSX } from 'solid-js'
import type { SourceItem } from '../contract.ts'

/** How a provider's items look in the Issues section. */
export type SourceView = {
  provider: string
  label: string
  /** Said when the mapped scopes have nothing active. */
  empty: string
  searchPlaceholder: string
  /** One item's row. `workspace` names its connection when the list mixes several. */
  Row(props: { item: SourceItem; workspace: string | null }): JSX.Element
}
