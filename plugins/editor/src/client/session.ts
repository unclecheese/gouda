// What the Editor keeps for the app session, across remounts: each worktree's documents, so a file
// closed and opened again keeps its undo history, where the reader was in each file, and which
// folders are open in the tree.
import { createSignal, type Signal } from 'solid-js'
import type { CodeViewState } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { createDocumentPool, type DocumentPool } from '@gouda/ui/code-editor/document.ts'

export type EditorSession = { pool: DocumentPool; viewStates: Map<string, CodeViewState>; expanded: Signal<ReadonlySet<string>> }

const sessions = new WeakMap<object, Map<string, EditorSession>>()

/** Keyed by the API client as well as the worktree, since each document saves through the client that opened it. */
export function editorSession(api: object, worktreeId: string): EditorSession {
  let byWorktree = sessions.get(api)
  if (!byWorktree) sessions.set(api, (byWorktree = new Map()))
  let session = byWorktree.get(worktreeId)
  if (!session) byWorktree.set(worktreeId, (session = { pool: createDocumentPool(), viewStates: new Map(), expanded: createSignal<ReadonlySet<string>>(new Set()) }))
  return session
}

/** Saves the worktree's unsaved documents, as before a branch switch rewrites its files. */
export function saveDocuments(api: object, worktreeId: string): Promise<void> {
  return sessions.get(api)?.get(worktreeId)?.pool.flushAll() ?? Promise.resolve()
}

let closer: { root: HTMLElement; close(): void } | null = null

/** The mounted Editor registers how ⌘W closes its active tab; the returned function unregisters it. */
export function onCloseTab(root: HTMLElement, close: () => void): () => void {
  const registered = { root, close }
  closer = registered
  return () => {
    if (closer === registered) closer = null
  }
}

/** ⌘W: closes the Editor's active tab when focus is inside the Editor. Returns whether it did. */
export function closeFocusedTab(): boolean {
  if (!closer?.root.contains(document.activeElement)) return false
  closer.close()
  return true
}
