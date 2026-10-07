import type { Worktree } from '@gouda/protocol/domain.ts'
import type { NoteLocation } from '../contract/notes.ts'
import type { NotesStore } from './store.ts'

const MAX_NOTES = 10
const MAX_BYTES_PER_NOTE = 2000

/** Keeps the head of the text within `bytes` of UTF-8, without splitting a character. */
const truncate = (text: string, bytes: number): string => {
  const encoded = Buffer.from(text)
  return encoded.length <= bytes ? text : encoded.subarray(0, bytes).toString().replace(/�+$/, '')
}

/** The notes Claude is handed for a worktree: included, non-empty ones, worktree first, then project, then everywhere. */
export async function notesContext(store: NotesStore, worktree: Worktree): Promise<string | null> {
  const locations: NoteLocation[] = [
    { scope: 'worktree', worktreeId: worktree.id },
    { scope: 'project', projectId: worktree.projectId },
    { scope: 'global' },
  ]
  const sections: string[] = []
  for (const location of locations) {
    for (const summary of await store.list(location)) {
      if (sections.length === MAX_NOTES) break
      if (!summary.included) continue
      const note = await store.read(location, summary.slug).catch(() => null)
      const body = note?.body.trim()
      if (!note || !body) continue
      sections.push(`### ${note.title} (${note.kind})\n${truncate(body, MAX_BYTES_PER_NOTE)}`)
    }
  }
  return sections.length ? ['## Notes', ...sections].join('\n') : null
}
