import { createEffect, createSignal, on, type Accessor } from 'solid-js'
import type { Conflicts } from '@gouda/plugin-changes/contract/changes.ts'
import type { EditorConflicts, EditorOpenRequest, EditorRequest } from '@gouda/plugin-editor/client/api.ts'
import type { EditorEntryKind } from '@gouda/plugin-editor/contract/editor.ts'
import type { WorkingLine } from '@gouda/plugin-editor/contract/markers.ts'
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

/**
 * Switches to the Editor and opens `path` in the selected worktree, revealing `line` when given. A line
 * numbered at `from`, a commit sha or `index`, is first carried onto the file on disk; if that fails,
 * it opens at the line as given.
 */
export function openInEditor(app: App, request: EditorOpenRequest, from?: string) {
  const worktree = app.worktree()
  if (!worktree) return
  if (!from || request.line === undefined) return ask(app, { open: request })
  const query = new URLSearchParams({ path: request.path, line: String(request.line), from })
  void app.api
    .get<WorkingLine>(`/v1/worktrees/${worktree.id}/editor/working-line?${query}`)
    .then((found) => found.line, () => request.line)
    .then((line) => {
      if (app.worktree()?.id === worktree.id) ask(app, { open: { ...request, line } })
    })
}

/** Switches to the Editor with its Search tab showing, searching for `query` when given. */
export const findInFiles = (app: App, query?: string) => ask(app, { find: { query } })

/** Switches to the Editor, asking for a new file or folder's name beside the file in front. */
export const createInEditor = (app: App, kind: EditorEntryKind) => ask(app, { create: kind })

/** Switches to the Editor, asking whether to move the file in front to the Trash. */
export const deleteInEditor = (app: App) => ask(app, { delete: true })

/** Switches to the Editor, asking for a new name for the file in front. */
export const renameInEditor = (app: App) => ask(app, { rename: true })

/**
 * The worktree's conflicted text files and what each side is called, read from Changes again whenever its git status
 * moves while some are conflicted. Call it inside a component.
 */
export function editorConflicts(app: App, worktreeId: string): Accessor<EditorConflicts | null> {
  const [conflicts, setConflicts] = createSignal<EditorConflicts | null>(null)
  let asked = 0
  createEffect(on(() => app.data.git[worktreeId], (git) => {
    const ask = ++asked
    if (!git?.conflicted) return setConflicts(null)
    app.api.get<Conflicts>(`/v1/worktrees/${worktreeId}/changes/conflicts`).then(
      ({ sides, files }) => {
        if (ask !== asked) return
        setConflicts({ sides: { ours: sides.ours.label, theirs: sides.theirs.label }, paths: files.filter((file) => !file.binary && !file.link).map((file) => file.path) })
      },
      () => {},
    )
  }))
  return conflicts
}

/** Marks a conflicted file resolved through Changes, which refuses one with conflict markers left unless `force`. */
export async function markResolved(app: App, worktreeId: string, path: string, force: boolean): Promise<void> {
  await app.api.post(`/v1/worktrees/${worktreeId}/changes/stage`, force ? { paths: [path], force: true } : { paths: [path] })
  app.notify('info', `Marked ${path} resolved.`)
}
