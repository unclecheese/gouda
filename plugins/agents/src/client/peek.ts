import { createSignal } from 'solid-js'

/** A file to show in the File peek: an absolute or `~/` path, and the lines Claude pointed at. */
export type PeekTarget = { path: string; line?: number; endLine?: number }

/** What a worktree's File peek shows. `opened` counts up on every open, so opening a file again reads it again. */
export type Peek = { target: PeekTarget; opened: number }

/** Each worktree's File peek, kept while the Agent tool is off screen. */
export function createPeeks() {
  const [peeks, setPeeks] = createSignal<Record<string, Peek | undefined>>({})
  let opened = 0
  return {
    get: (worktreeId: string): Peek | null => peeks()[worktreeId] ?? null,
    open(worktreeId: string, target: PeekTarget): void {
      setPeeks((all) => ({ ...all, [worktreeId]: { target, opened: ++opened } }))
    },
    close(worktreeId: string): void {
      setPeeks((all) => ({ ...all, [worktreeId]: undefined }))
    },
  }
}

export type Peeks = ReturnType<typeof createPeeks>
