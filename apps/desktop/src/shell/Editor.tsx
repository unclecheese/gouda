import { Show } from 'solid-js'
import { EditorView } from '@gouda/plugin-editor/client/EditorView.tsx'
import { useApp } from '../state/app.tsx'

export function Editor() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => <EditorView api={app.api} worktreeId={worktreeId} request={app.editorRequests.for(worktreeId)} onRequestTaken={app.editorRequests.take} />}
    </Show>
  )
}
