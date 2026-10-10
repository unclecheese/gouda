// Keeping the Editor in step with the worktree on disk, which Claude and git change too.
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import type { EditorApi } from './api.ts'

/**
 * Calls `refresh` whenever what the Editor shows may be stale: the worktree's git status changed (a
 * pull or a discard rewrites files without the window losing focus), the events socket reconnected,
 * or the window regained focus.
 */
export function onStale(api: Pick<EditorApi, 'on'>, worktreeId: string, refresh: () => void): () => void {
  const offStatus = api.on('git:status', (payload: { worktreeId: string }) => payload.worktreeId === worktreeId && refresh())
  const offSocket = api.on('socket:reconnected', refresh)
  window.addEventListener('focus', refresh)
  return () => {
    offStatus()
    offSocket()
    window.removeEventListener('focus', refresh)
  }
}

/** Reads a clean document again and quietly takes the text on disk. A document that's dirty or saving, before or after the read, is left alone. Read failures reject. */
export async function reloadClean(document: CodeDocument, read: () => Promise<string>): Promise<void> {
  if (document.dirty() || document.saving()) return
  const before = document.text()
  const text = await read()
  if (!document.dirty() && !document.saving() && text !== before) document.replace(text, { saved: true, expectedText: before })
}
