import { createMemo, createSignal } from 'solid-js'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'

/** A file to show in the File peek: an absolute or `~/` path, and the lines Claude pointed at. */
export type PeekTarget = { path: string; line?: number; endLine?: number }

/**
 * What a worktree's File peek shows. `opened` counts up on every open, reload and step through
 * history, so each of those reads the file again.
 */
export type Peek = { target: PeekTarget; opened: number; canGoBack: boolean; canGoForward: boolean }

/** A worktree's File peek: what it shows, and what the Agent tool can do with it. */
export type PeekControls = {
  /** What the peek shows, or null when it's closed. */
  current(): Peek | null
  open(target: PeekTarget): void
  close(): void
  reload(): void
  back(): void
  forward(): void
  /** Reads a file for the peek by absolute or `~/` path. */
  read(path: string): Promise<LocalFile>
  /** An image's bytes, for a file `read` found to be one. */
  image(path: string): Promise<Blob>
  /** Opens a file in the worktree, by its relative path, in the Editor. */
  openInEditor(path: string, line?: number): void
  reveal(path: string): void
  /** The peek's width in pixels on this device, or null for the default. */
  width(): number | null
  setWidth(width: number): void
}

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
  /** Shows `target` and drops any files ahead of the current one. The file already shown moves to the new lines rather than adding a step. */
  const open = (worktreeId: string, target: PeekTarget): void => {
    setPeeks((all) => {
      const history = all[worktreeId]
      const kept = history?.targets.slice(0, history.at + 1) ?? []
      if (kept.at(-1)?.path === target.path) kept.pop()
      const targets = [...kept, target].slice(-HISTORY)
      return { ...all, [worktreeId]: { targets, at: targets.length - 1, opened: ++opened } }
    })
  }
  /** Hides the worktree's peek and forgets its history. */
  const close = (worktreeId: string): void => {
    setPeeks((all) => ({ ...all, [worktreeId]: undefined }))
  }
  const storeWidth = (next: number): void => {
    setWidth(next)
    try {
      localStorage.setItem(WIDTH_KEY, String(next))
    } catch {
      // Storage can be unavailable; the width just won't survive a reload.
    }
  }

  return {
    open,
    close,
    /**
     * The peek of whichever worktree `worktreeId` names, minus what only the app can do. Another
     * worktree's peek changing leaves its `current` alone.
     */
    of(worktreeId: () => string): Omit<PeekControls, 'read' | 'image' | 'openInEditor' | 'reveal'> {
      const history = createMemo(() => peeks()[worktreeId()])
      const current = createMemo((): Peek | null => {
        const shown = history()
        if (!shown) return null
        return {
          target: shown.targets[shown.at]!,
          opened: shown.opened,
          canGoBack: shown.at > 0,
          canGoForward: shown.at < shown.targets.length - 1,
        }
      })
      return {
        current,
        open: (target) => open(worktreeId(), target),
        close: () => close(worktreeId()),
        reload: () => step(worktreeId(), 0),
        back: () => step(worktreeId(), -1),
        forward: () => step(worktreeId(), 1),
        width,
        setWidth: storeWidth,
      }
    },
  }
}

export type Peeks = ReturnType<typeof createPeeks>
