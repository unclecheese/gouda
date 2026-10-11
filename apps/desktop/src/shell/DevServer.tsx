import { Show } from 'solid-js'
import { DevServerView } from '@gouda/plugin-terminal/client/DevServerView.tsx'
import { useApp } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'

export function DevServer() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id}>
      {(worktreeId) => <DevServerView api={app.api} worktreeId={worktreeId()} onOpen={(url) => void openExternal(url).catch(app.fail)} onError={app.fail} />}
    </Show>
  )
}
