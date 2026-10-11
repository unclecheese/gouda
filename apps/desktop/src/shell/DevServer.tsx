import { Show } from 'solid-js'
import { DevServerPill } from '@gouda/plugin-terminal/client/DevServerPill.tsx'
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

export function DevServerHeaderPill() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id}>
      {(worktreeId) => <DevServerPill api={app.api} worktreeId={worktreeId()} onShow={() => app.setUi({ tool: 'dev-server', section: null })} onError={app.fail} />}
    </Show>
  )
}
