/** The most the assembled block may weigh, in UTF-8 bytes. */
export const MAX_CONTEXT_BYTES = 512 * 1024

/**
 * How a section trims what its provider returns. Every rule keeps at most `maxItems` items.
 * `truncate-tail` cuts each body and detail to `maxBytesPerItem`; `omit-with-marker` does the same and
 * also tells Claude how many items were left out; `index-only` keeps only labels, dropping bodies and details.
 */
export type ContextOverflow = 'truncate-tail' | 'index-only' | 'omit-with-marker'

export type ContextBudget = { maxItems?: number; maxBytesPerItem?: number; overflow: ContextOverflow }

/** Where an item can be edited: a tool in the rail, in `worktreeId` when it isn't the worktree on show, and what to open there. */
export type ContextJump = { tool: string; label: string; worktreeId?: string; id?: string }

export type ContextItem = {
  id: string
  kind: string
  label: string
  body?: string
  details?: string[]
  jump?: ContextJump
  origin?: { author: string }
}

export type ContextSectionState = {
  id: string
  label: string
  defaultIncluded: boolean
  included: boolean
  budget: ContextBudget
  items: ContextItem[]
  /** The text this section adds to the block, whether or not it's included. */
  compact: string
  /** Items the budget left out. */
  omitted: number
  /** The items the worktree leaves out: listed, but adding nothing to the block. */
  leftOut: string[]
  /** Set when the section couldn't be read. */
  absent?: { reason: string }
}

export type ContextWorktree = { id: string; name: string; repo: string; branch: string }

/** The payload of `GET /v1/worktrees/:id/context`. */
export type WorktreeContext = {
  worktree: ContextWorktree
  sections: ContextSectionState[]
  /** What Claude gets: the included sections' compact text under a heading, or empty for nothing. */
  block: string
}

/** The payload of `POST /v1/sessions/:id/context`: whether it waits for the turn, and what it sent. */
export type ContextSent = {
  queued: boolean
  /** Each sent section's compact text, by section id. */
  sections: Record<string, string>
}

/** The selection key that leaves one of a section's items out of a worktree's context, when it maps to false. */
export const itemKey = (sectionId: string, itemId: string) => `${sectionId}/${itemId}`

export const bytesOf = (text: string): number => new TextEncoder().encode(text).byteLength

/** The sections a send delivers, as each one's compact text: the included ones with something to say. */
export const sentSections = (context: WorktreeContext): Record<string, string> =>
  Object.fromEntries(context.sections.filter((s) => s.included && s.compact.trim()).map((s) => [s.id, s.compact]))

/** The included sections' compact text under the worktree heading, or empty when none of them has any. */
export function contextBlock(worktree: ContextWorktree, sections: Pick<ContextSectionState, 'compact' | 'included'>[]): string {
  const parts = sections.filter((section) => section.included).map((section) => section.compact.trim()).filter(Boolean)
  return parts.length ? [`# Worktree: ${worktree.name} (${worktree.repo} · ${worktree.branch})`, ...parts].join('\n\n') : ''
}
