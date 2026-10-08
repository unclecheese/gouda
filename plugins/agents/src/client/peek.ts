import { createSignal } from 'solid-js'

/** A file to show in the File peek: an absolute or `~/` path, and the lines Claude pointed at. */
export type PeekTarget = { path: string; line?: number; endLine?: number }

/**
 * What a worktree's File peek shows. `opened` counts up on every open, reload and step through
 * history, so each of those reads the file again.
 */
export type Peek = { target: PeekTarget; opened: number; canGoBack: boolean; canGoForward: boolean }

type PeekHistory = { targets: PeekTarget[]; at: number; opened: number }

/** How many files Back and Forward step through. */
const HISTORY = 10
const WIDTH_KEY = 'gouda.peek.width'

function storedWidth(): number | null {
  try {
    const width = Number(localStorage.getItem(WIDTH_KEY))
    return width > 0 ? width : null
  } catch {
    return null
  }
}

/** Each worktree's File peek and the files it showed, kept while the Agent tool is off screen, and its width on this device. */
export function createPeeks() {
  const [peeks, setPeeks] = createSignal<Record<string, PeekHistory | undefined>>({})
  const [width, setWidth] = createSignal(storedWidth())
  let opened = 0
  const step = (worktreeId: string, by: number): void => {
    setPeeks((all) => {
      const history = all[worktreeId]
      if (!history) return all
      const at = Math.max(0, Math.min(history.targets.length - 1, history.at + by))
      return { ...all, [worktreeId]: { ...history, at, opened: ++opened } }
    })
  }

  return {
    get(worktreeId: string): Peek | null {
      const history = peeks()[worktreeId]
      if (!history) return null
      return {
        target: history.targets[history.at]!,
        opened: history.opened,
        canGoBack: history.at > 0,
        canGoForward: history.at < history.targets.length - 1,
      }
    },
    /** Shows `target` and drops any files ahead of the current one. The file already shown moves to the new lines rather than adding a step. */
    open(worktreeId: string, target: PeekTarget): void {
      setPeeks((all) => {
        const history = all[worktreeId]
        const kept = history?.targets.slice(0, history.at + 1) ?? []
        if (kept.at(-1)?.path === target.path) kept.pop()
        const targets = [...kept, target].slice(-HISTORY)
        return { ...all, [worktreeId]: { targets, at: targets.length - 1, opened: ++opened } }
      })
    },
    reload: (worktreeId: string) => step(worktreeId, 0),
    back: (worktreeId: string) => step(worktreeId, -1),
    forward: (worktreeId: string) => step(worktreeId, 1),
    /** Hides the worktree's peek and forgets its history. */
    close(worktreeId: string): void {
      setPeeks((all) => ({ ...all, [worktreeId]: undefined }))
    },
    /** The peek's width in pixels on this device, or null for the default. */
    width,
    setWidth(next: number): void {
      setWidth(next)
      try {
        localStorage.setItem(WIDTH_KEY, String(next))
      } catch {
        // Storage can be unavailable; the width just won't survive a reload.
      }
    },
  }
}

export type Peeks = ReturnType<typeof createPeeks>
