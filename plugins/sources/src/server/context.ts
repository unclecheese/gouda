import { pastedContent, type ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { SourceDetail, SourceLink } from '../contract.ts'
import type { SourceProvider } from './provider.ts'

/** An item linked to a worktree, with its provider and its detail as Gouda last read it, or null when it never has. */
export type LinkedItem = { link: SourceLink; provider: SourceProvider; item: SourceDetail | null }

/**
 * The items linked to a worktree, read from Gouda's copy only, never the source. When Gouda has no copy
 * of one, the section is absent rather than quietly short.
 */
export function issuesSection(linked: (worktreeId: string) => LinkedItem[]): ContextSection {
  return {
    id: 'issues',
    label: 'Linked issues',
    order: 20,
    defaultIncluded: true,
    budget: { maxItems: 50, maxBytesPerItem: 1000, overflow: 'omit-with-marker' },
    items: (worktree) => {
      const items = linked(worktree.id)
      const unread = items.filter((linked) => !linked.item).length
      if (unread) throw new Error(`Gouda hasn't read ${unread} of the linked issues yet.`)
      return items.map(({ provider, item }) => provider.summarize(item!))
    },
    // Bodies are the source's, not the user's, so they go to Claude as pasted content.
    format: (items) => {
      if (!items.length) return ''
      const described = items.map((item) => [`### ${item.label}`, ...(item.details ?? []), ...(item.body ? [pastedContent(item.body)] : [])].join('\n'))
      return ['## Linked issues', ...described].join('\n\n')
    },
  }
}
