// Worktree-relative paths as the Editor keys its tabs, documents and folders by them.
import type { CodeDocument, DocumentPool } from '@gouda/ui/code-editor/document.ts'

/** Whether `path` is `prefix` or inside it. */
export const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`)

/** Where `path` is once `from` is renamed to `to`. */
export const movedPath = (path: string, from: string, to: string) => (under(path, from) ? to + path.slice(from.length) : path)

export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

/** The pooled documents for `path` and every file inside it. */
export const documentsUnder = (pool: DocumentPool, path: string): CodeDocument[] =>
  pool.keys().flatMap((key) => (under(key, path) ? [pool.get(key)!] : []))
