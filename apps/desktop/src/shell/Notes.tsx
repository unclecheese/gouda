import { Show } from 'solid-js'
import { NotesView } from '@gouda/plugin-notes/client/NotesView.tsx'
import { useApp } from '../state/app.tsx'

export function Notes() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => <NotesView api={app.api} worktreeId={worktreeId} projectId={app.worktree()!.projectId} onSaved={() => app.notify('info', 'Note saved')} />}
    </Show>
  )
}
