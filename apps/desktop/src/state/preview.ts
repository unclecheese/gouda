import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createEffect } from 'solid-js'
import { isLive } from '@gouda/protocol/domain.ts'
import type { PreviewHost, PreviewState } from '@gouda/plugin-preview/contract.ts'
import { useApp } from './app.tsx'

const states = new Map<string, PreviewState>()
const handlers = new Set<(state: PreviewState) => void>()
let listening: Promise<unknown> | null = null

/** Hears every preview's state from the start, so a preview's first one isn't lost before a pane listens. */
const ready = () => (listening ??= listen<PreviewState>('preview-state', ({ payload }) => {
  states.set(payload.key, payload)
  for (const handler of handlers) handler(payload)
}))

/** Tauri's previews: child webviews of the main window, one per worktree, private to it. */
export const tauriPreviews: PreviewHost & { keys(): string[] } = {
  open: async (key, url) => (await ready(), invoke<boolean>('preview_open', { key, url })),
  load: (key, url) => invoke<boolean>('preview_load', { key, url }),
  bounds: (key, rect, viewport) => invoke('preview_bounds', { key, rect, viewport }),
  show: (key) => invoke('preview_show', { key }),
  hide: (key) => invoke('preview_hide', { key }),
  command: (key, action) => invoke<boolean>('preview_command', { key, action }),
  close: (key) => {
    states.delete(key)
    return invoke('preview_close', { key })
  },
  state: (key) => states.get(key),
  onState(handler) {
    void ready()
    handlers.add(handler)
    return () => handlers.delete(handler)
  },
  keys: () => [...states.keys()],
}

/** Closes the preview of a worktree once it's archived or gone, and with it everything the preview stored. */
export function PreviewSync() {
  const app = useApp()
  createEffect(() => {
    const live = new Set(app.data.worktrees.filter(isLive).map((w) => w.id))
    for (const key of tauriPreviews.keys()) if (!live.has(key)) void tauriPreviews.close(key).catch(() => {})
  })
  return null
}
