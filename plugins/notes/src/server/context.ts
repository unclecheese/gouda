import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ContextItem } from '@gouda/plugin-agents/contract/context.ts'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { NotesStore } from './store.ts'

/** A worktree's included, non-empty notes, each opening in that worktree's Context tool. */
async function includedNotes(store: NotesStore, worktreeId: string, label: string): Promise<ContextItem[]> {
  const items: ContextItem[] = []
  for (const summary of await store.list(worktreeId)) {
    if (!summary.included) continue
    const note = await store.read(worktreeId, summary.slug).catch(() => null)
    const body = note?.body.trim()
    if (!note || !body) continue
    items.push({ id: note.slug, kind: note.kind, label: note.title, body, origin: { author: note.author }, jump: { tool: 'context', label, worktreeId, id: note.slug } })
  }
  return items
}

const noteList = (heading: string) => (items: ContextItem[]) =>
  items.length ? [heading, ...items.map((item) => `### ${item.label} (${item.kind})\n${item.body ?? ''}`)].join('\n') : ''

export function notesSection(store: () => NotesStore | null): ContextSection {
  return {
    id: 'notes',
    label: 'Notes',
    order: 30,
    defaultIncluded: true,
    budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
    items: async (worktree) => {
      const notes = store()
      return notes ? includedNotes(notes, worktree.id, 'Edit note') : []
    },
    format: noteList('## Notes'),
  }
}

/** The project's Main's included notes, which every other worktree in the project is given too. */
export function projectNotesSection(store: () => NotesStore | null, mainOf: (worktree: Worktree) => Worktree | null): ContextSection {
  return {
    id: 'project-notes',
    label: 'Project notes',
    order: 32,
    defaultIncluded: true,
    budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
    items: async (worktree) => {
      const notes = store()
      const main = mainOf(worktree)
      return notes && main && main.id !== worktree.id ? includedNotes(notes, main.id, `Edit on ${main.name}`) : []
    },
    format: noteList('## Project notes'),
  }
}

/** What Settings › Context tells Claude in every worktree of every project. */
export function globalContextSection(text: () => string | null): ContextSection {
  return {
    id: 'global',
    label: 'Global context',
    order: 34,
    defaultIncluded: true,
    budget: { maxItems: 1, maxBytesPerItem: 8000, overflow: 'truncate-tail' },
    items: () => {
      const body = text()?.trim()
      return body ? [{ id: 'global', kind: 'setting', label: 'Global context', body, jump: { tool: 'settings', label: 'Edit in Settings', id: 'context' } }] : []
    },
    format: (items) => (items.length ? `## Global context\n${items[0]!.body ?? ''}` : ''),
  }
}
