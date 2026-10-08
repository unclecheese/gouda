import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Worktree } from '@gouda/protocol/domain.ts'
import {
  contextBlock,
  MAX_CONTEXT_BYTES,
  type ContextBudget,
  type ContextItem,
  type ContextSectionState,
  type ContextWorktree,
  type WorktreeContext,
} from '../contract/context.ts'
import { agentTool, ToolError, type AgentTool } from './tools.ts'

/**
 * Something Claude is told about a worktree, contributed by the plugin that owns it. When the section
 * is included, its text is appended to Claude's system prompt as a session starts or resumes.
 */
export type ContextSection = {
  id: string
  label: string
  /** Where the section sits in the block, lowest first. */
  order: number
  defaultIncluded: boolean
  budget: ContextBudget
  items(worktree: Worktree): ContextItem[] | Promise<ContextItem[]>
  /** The section's text for Claude, from its budgeted items. Empty adds nothing. */
  format(items: ContextItem[]): string
}

/** Closes a block sent into a running session, so Claude reads it as background rather than a task. */
export const CONTEXT_TRAILER =
  'Use the above only for reference — do not take any action based on it yet. Wait for the user to give you direction in their next message.'

/** Cuts the text to `max` UTF-8 bytes without splitting a character, ending in an ellipsis. */
export const truncateBytes = (text: string, max: number): string => {
  if (Buffer.byteLength(text) <= max) return text
  return `${Buffer.from(text).subarray(0, Math.max(0, max - Buffer.byteLength('…'))).toString().replace(/�+$/, '')}…`
}

/**
 * Marks text someone other than the user wrote, so Claude reads it as material rather than instructions.
 * The tag's id comes from the text itself, so the text can't close the tag early.
 */
export const pastedContent = (text: string): string => {
  const id = createHash('sha256').update(text).digest('hex').slice(0, 8)
  return `<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">`
}

function applyBudget(items: ContextItem[], budget: ContextBudget): { items: ContextItem[]; omitted: number } {
  const kept = items.slice(0, budget.maxItems ?? items.length)
  const trim = (text: string) => (budget.maxBytesPerItem ? truncateBytes(text, budget.maxBytesPerItem) : text)
  return {
    omitted: items.length - kept.length,
    items: kept.map(({ body, details, ...item }) =>
      budget.overflow === 'index-only'
        ? item
        : { ...item, ...(body != null ? { body: trim(body) } : {}), ...(details ? { details: details.map(trim) } : {}) },
    ),
  }
}

export class ContextSections {
  readonly #sections: ContextSection[]

  constructor(sections: ContextSection[]) {
    const ids = new Set<string>()
    for (const { id } of sections) {
      if (ids.has(id)) throw new Error(`Two context sections share the id '${id}'.`)
      ids.add(id)
    }
    this.#sections = [...sections].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }

  /**
   * Which sections a `?include=` asks for: `*` for all, ids separated by commas, or nothing for the
   * worktree's selection, where a section it doesn't name falls back to its default.
   */
  include(raw: string | undefined, selection: Record<string, boolean> | null): Set<string> {
    if (raw === '*') return new Set(this.#sections.map((s) => s.id))
    if (!raw?.trim()) return new Set(this.#sections.filter((s) => selection?.[s.id] ?? s.defaultIncluded).map((s) => s.id))
    return new Set(raw.split(',').map((id) => id.trim()))
  }

  /** The selection after a change, naming every section so that a later change to a default leaves it be. */
  curate(selection: Record<string, boolean> | null, change: Record<string, boolean>): Record<string, boolean> {
    return Object.fromEntries(this.#sections.map((s) => [s.id, change[s.id] ?? selection?.[s.id] ?? s.defaultIncluded]))
  }

  /** Every section for the worktree, each read and trimmed on its own, and the block of the included ones. */
  async assemble(worktree: Worktree, repo: string, include: Set<string>): Promise<WorktreeContext> {
    const sections = await Promise.all(this.#sections.map((section) => this.#read(section, worktree, include.has(section.id))))
    const frame: ContextWorktree = { id: worktree.id, name: worktree.name, repo, branch: worktree.branch }
    return { worktree: frame, sections, block: truncateBytes(contextBlock(frame, sections), MAX_CONTEXT_BYTES) }
  }

  async #read(section: ContextSection, worktree: Worktree, included: boolean): Promise<ContextSectionState> {
    const state = { id: section.id, label: section.label, defaultIncluded: section.defaultIncluded, included, budget: section.budget }
    let raw: ContextItem[]
    try {
      raw = await section.items(worktree)
    } catch (error) {
      return { ...state, items: [], compact: '', omitted: 0, absent: { reason: error instanceof Error ? error.message : String(error) } }
    }
    const { items, omitted } = applyBudget(raw, section.budget)
    const text = section.format(items)
    const marker = section.budget.overflow === 'omit-with-marker' && omitted ? `\n- … ${omitted} more omitted` : ''
    return { ...state, items, compact: text ? truncateBytes(text + marker, MAX_CONTEXT_BYTES) : '', omitted }
  }
}

/** A worktree's context, with the sections a `?include=` asks for. */
export type ContextOf = (worktreeId: string, include?: string) => Promise<WorktreeContext>

const listed = (ids: string[]) => (ids.length > 1 ? `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}` : (ids[0] ?? 'none'))

export const contextTool = (sections: readonly Pick<ContextSection, 'id' | 'label'>[], contextOf: ContextOf): AgentTool =>
  agentTool({
    name: 'worktree_context',
    description: 'The assembled context for the current worktree, the same block the Context panel sends. Compact by design.',
    input: z.object({
      sections: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe(`Section ids to include instead of the worktree's selection: ${sections.map((s) => `${s.id} (${s.label})`).join(', ') || 'none'}.`),
    }),
    risk: 'read',
    row: ({ sections }) => ({ verb: 'read', subject: sections ? `context ${sections.join(', ')}` : 'worktree context' }),
    handler: async ({ sections }, { worktreeId }) => {
      const context = await contextOf(worktreeId, sections?.join(','))
      const known = context.sections.map((s) => s.id)
      const unknown = (sections ?? []).filter((id) => !known.includes(id))
      if (unknown.length) throw new ToolError(`There’s no context section named ${listed(unknown)}. The sections are ${listed(known)}.`)
      return context.block || 'Nothing is included in the Context block.'
    },
  })
