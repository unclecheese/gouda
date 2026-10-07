// Unsaved editor text is kept in local storage, so a crash or reload doesn't lose it. It comes back
// when the file is next opened, and nothing writes it to disk by itself.
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { readStored, writeStored } from './storage.ts'

const KEY_PREFIX = 'gouda.editor.recovery.'
const RECOVERY_MS = 250

const keyOf = (worktreeId: string, path: string) => KEY_PREFIX + JSON.stringify([worktreeId, path])
const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; write(): void }>()

/** The unsaved text kept for a file, if any. */
export function recoveredText(worktreeId: string, path: string): string | null {
  const saved = readStored(keyOf(worktreeId, path)) as { text?: unknown } | null
  return typeof saved?.text === 'string' ? saved.text : null
}

/** Keeps the document's text shortly, while it's dirty, or forgets it once it's clean. */
export function keepRecovery(worktreeId: string, document: CodeDocument): void {
  const key = keyOf(worktreeId, document.key)
  if (pending.has(key)) return
  const write = () => {
    clearTimeout(entry.timer)
    pending.delete(key)
    writeStored(key, document.dirty() ? { text: document.text() } : null)
  }
  const entry = { timer: setTimeout(write, RECOVERY_MS), write }
  pending.set(key, entry)
}

export function dropRecovery(worktreeId: string, path: string): void {
  const key = keyOf(worktreeId, path)
  const entry = pending.get(key)
  if (entry) clearTimeout(entry.timer)
  pending.delete(key)
  writeStored(key, null)
}

/** Writes any text still waiting to be kept, e.g. as the window unloads. */
export function flushRecovery(): void {
  for (const entry of [...pending.values()]) entry.write()
}
