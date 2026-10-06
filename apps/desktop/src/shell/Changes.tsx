import { Show } from 'solid-js'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { useApp } from '../state/app.tsx'

export function Changes() {
  const app = useApp()
  return (
    <Show when={app.worktree()}>
      {(worktree) => <ChangesView api={app.api} worktreeId={worktree().id} onError={app.fail} onCommitted={() => app.notify('info', 'Committed.')} />}
    </Show>
  )
}
