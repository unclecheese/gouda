import { Show } from 'solid-js'
import { ApiView } from '@gouda/plugin-api/client/ApiView.tsx'
import { useApp } from '../state/app.tsx'

export function Api() {
  const app = useApp()
  return (
    <Show when={app.worktree()} keyed>
      {(worktree) => <ApiView api={app.api} worktreeId={worktree.id} projectId={worktree.projectId} />}
    </Show>
  )
}
