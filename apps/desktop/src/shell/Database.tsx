import { Show } from 'solid-js'
import { DatabaseView } from '@gouda/plugin-database/client/DatabaseView.tsx'
import { useApp } from '../state/app.tsx'

export function Database() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => <DatabaseView api={app.api} worktreeId={worktreeId} projectId={app.worktree()?.projectId ?? ''} />}
    </Show>
  )
}
