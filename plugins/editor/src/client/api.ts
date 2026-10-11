import type { ConflictLabels } from '@gouda/ui/code-editor/conflicts.ts'
import type { EditorEntryKind } from '../contract/editor.ts'

/** The slice of the renderer's API client the Editor tool needs. */
export type EditorApi = {
  get<T>(path: string): Promise<T>
  blob(path: string): Promise<Blob>
  post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  socketUrl(path: string): string
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}

/** Asks the Editor to open a file and, given a 1-based `line`, place the cursor there and centre it. */
export type EditorOpenRequest = { path: string; line?: number }

/**
 * What another tool can ask of a mounted Editor: open a file, show find in files, searching for `query`
 * when given, ask for a new file or folder's name beside the file in front, ask for a new name for the
 * file in front, or ask to move the file in front to the Trash.
 */
export type EditorRequest = { open: EditorOpenRequest } | { find: { query?: string } } | { create: EditorEntryKind } | { rename: true } | { delete: true }

/** A worktree's conflicted files, by path, and what git's two sides are called, e.g. "origin/main" and "Your commit 9bf09c2 feat". */
export type EditorConflicts = { sides: ConflictLabels; paths: readonly string[] }
