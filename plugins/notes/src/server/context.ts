import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ContextItem } from '@gouda/plugin-agents/contract/context.ts'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import { NOTE_SCOPE_LABEL, type NoteLocation } from '../contract/notes.ts'
import type { NotesStore } from './store.ts'

/** The included, non-empty notes for a worktree: its own first, then its project's, then everywhere's. */
async function notesFor(store: NotesStore, worktree: Worktree): Promise<ContextItem[]> {
  const locations: NoteLocation[] = [
    { scope: 'worktree', worktreeId: worktree.id },
    { scope: 'project', projectId: worktree.projectId },
    { scope: 'global' },
  ]
  const items: ContextItem[] = []
  for (const location of locations) {
    for (const summary of await store.list(location)) {
      if (!summary.included) continue
      const note = await store.read(location, summary.slug).catch(() => null)
      const body = note?.body.trim()
      if (!note || !body) continue
      items.push({
        id: `${location.scope}:${note.slug}`,
        kind: note.kind,
        label: note.title,
        body,
        details: [NOTE_SCOPE_LABEL[location.scope]],
        origin: { author: note.author },
        jump: { tool: 'notes', label: 'Edit in Notes', scope: location.scope, id: note.slug },
      })
    }
  }
  return items
}

export function notesSection(store: () => NotesStore | null): ContextSection {
  return {
    id: 'notes',
    label: 'Notes',
    order: 30,
    defaultIncluded: true,
    budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
    items: async (worktree) => {
      const notes = store()
      return notes ? notesFor(notes, worktree) : []
    },
    format: (items) => (items.length ? ['## Notes', ...items.map((item) => `### ${item.label} (${item.kind})\n${item.body ?? ''}`)].join('\n') : ''),
  }
}
