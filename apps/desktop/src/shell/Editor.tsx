import { Show } from 'solid-js'
import { EditorView } from '@gouda/plugin-editor/client/EditorView.tsx'
import { GoToFile as GoToFileDialog } from '@gouda/plugin-editor/client/GoToFile.tsx'
import { useApp } from '../state/app.tsx'
import { openInEditor } from '../state/editor.ts'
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

/** ⌘P over the selected worktree. A picked file opens as a preview tab in the Editor. */
export function GoToFile() {
  const app = useApp()
  return (
    <Show when={app.ui.goToFileOpen && app.worktree()?.id} keyed>
      {(worktreeId) => (
        <GoToFileDialog api={app.api} worktreeId={worktreeId} onOpen={(path) => openInEditor(app, { path })} onClose={() => app.setUi('goToFileOpen', false)} />
      )}
    </Show>
  )
}
