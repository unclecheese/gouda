import { getCurrentWebview } from '@tauri-apps/api/webview'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import type { FileSource } from '@gouda/plugin-agents/client/promptFiles.ts'
import { inTauri } from './dialogs.ts'

/** Files to attach from the app's picker and from drops on its window, by path. A browser has neither, so attaches their bytes instead. */
export function attachSource(): FileSource | undefined {
  if (!inTauri()) return undefined
  return {
    pick: async () => (await openDialog({ multiple: true, title: 'Attach files' })) ?? null,
    onDrag(handler) {
      let stop: (() => void) | undefined
      let stopped = false
      // Without the window's drop events, files still come by the picker and by paste.
      Promise.resolve()
        .then(() => getCurrentWebview().onDragDropEvent(({ payload }) => {
          if (payload.type === 'leave') return handler({ type: 'leave' })
          const { x, y } = payload.position.toLogical(window.devicePixelRatio)
          handler(payload.type === 'drop' ? { type: 'drop', x, y, paths: payload.paths } : { type: 'over', x, y })
        }))
        .then((unlisten) => (stopped ? unlisten() : (stop = unlisten)), () => undefined)
      return () => {
        stopped = true
        stop?.()
      }
    },
  }
}
