import { Show } from 'solid-js'
import { EditorView } from '@gouda/plugin-editor/client/EditorView.tsx'
import { useApp } from '../state/app.tsx'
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
