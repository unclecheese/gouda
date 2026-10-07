import { createSignal } from 'solid-js'
import type { EditorOpenRequest, EditorRequest } from '@gouda/plugin-editor/client/api.ts'
import type { App } from './app.tsx'

type Pending = { worktreeId: string; request: EditorRequest }

/** The request waiting for the Editor of one worktree, held until that Editor takes it. */
export function createEditorRequests() {
  const [pending, setPending] = createSignal<Pending | null>(null)
  return {
    for: (worktreeId: string) => {
      const next = pending()
      return next?.worktreeId === worktreeId ? next.request : null
    },
    push: (worktreeId: string, request: EditorRequest) => setPending({ worktreeId, request }),
    take: () => setPending(null),
  }
}

const ask = (app: App, request: EditorRequest) => {
  const worktree = app.worktree()
  if (!worktree) return
  app.editorRequests.push(worktree.id, request)
  app.setUi({ tool: 'editor', section: null })
}

/** Switches to the Editor and opens `path` in the selected worktree, revealing `line` when given. */
export const openInEditor = (app: App, request: EditorOpenRequest) => ask(app, { open: request })

/** Switches to the Editor with its Search tab showing. */
export const findInFiles = (app: App) => ask(app, { find: true })
