import { onCleanup, Show } from 'solid-js'
import { editorCommands } from '@gouda/plugin-editor/client/commands.ts'
import { EditorView } from '@gouda/plugin-editor/client/EditorView.tsx'
import { useApp, type ShellContext } from '../state/app.tsx'
import { findInFiles, openInEditor } from '../state/editor.ts'
import { addToMessage } from '../state/sessions.ts'

export function Editor() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => (
        <EditorView
          api={app.api}
          worktreeId={worktreeId}
          worktreePath={app.worktree()?.path ?? ''}
          request={app.editorRequests.for(worktreeId)}
          onRequestTaken={app.editorRequests.take}
          onAddToMessage={(reference) => addToMessage(app, worktreeId, reference)}
          onNotify={(message) => app.notify('info', message)}
        />
      )}
    </Show>
  )
}

/** The Editor's palette commands. A file picked in Go to file opens as a preview tab in the Editor. */
export function EditorCommands() {
  const app = useApp()
  onCleanup(app.commands.register(...editorCommands<ShellContext>({
    api: app.api,
    open: (ctx, path) => openInEditor(ctx.app, { path }),
    find: (ctx, query) => findInFiles(ctx.app, query),
  })))
  return null
}
