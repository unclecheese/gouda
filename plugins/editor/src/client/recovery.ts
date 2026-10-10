// Unsaved editor text is kept in local storage, so a crash or reload doesn't lose it. It comes back
// when the file is next opened, and nothing writes it to disk by itself.
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { readStored, storedKeys, writeStored } from './storage.ts'
import { movedPath, under } from './paths.ts'

const KEY_PREFIX = 'gouda.editor.recovery.'
const RECOVERY_MS = 250

const keyOf = (worktreeId: string, path: string) => KEY_PREFIX + JSON.stringify([worktreeId, path])
/** The path a recovery key is for, when it's this worktree's. */
const pathOf = (worktreeId: string, key: string): string | null => {
  try {
    const [id, path] = JSON.parse(key.slice(KEY_PREFIX.length)) as unknown[]
    return id === worktreeId && typeof path === 'string' ? path : null
  } catch {
    return null
  }
}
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

/** Forgets the unsaved text kept for `path` and everything inside it, whether or not it's open. */
export function dropRecoveryUnder(worktreeId: string, path: string): void {
  for (const key of new Set([...pending.keys(), ...storedKeys(KEY_PREFIX)])) {
    const file = pathOf(worktreeId, key)
    if (file !== null && under(file, path)) dropRecovery(worktreeId, file)
  }
}

/** Writes any text still waiting to be kept, e.g. as the window unloads. */
export function flushRecovery(): void {
  for (const entry of [...pending.values()]) entry.write()
}

/** Follows `from` being renamed to `to`: text kept for it, or for any file under it, moves with it. */
export function moveRecovery(worktreeId: string, from: string, to: string): void {
  flushRecovery()
  for (const key of storedKeys(KEY_PREFIX)) {
    const path = pathOf(worktreeId, key)
    if (path === null || !under(path, from)) continue
    const text = recoveredText(worktreeId, path)
    writeStored(key, null)
    if (text !== null) writeStored(keyOf(worktreeId, movedPath(path, from, to)), { text })
  }
}
