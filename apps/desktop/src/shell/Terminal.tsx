import { Show } from 'solid-js'
import { TerminalView } from '@gouda/plugin-terminal/client/TerminalView.tsx'
import { useApp } from '../state/app.tsx'
import { takeOpenedTerminal } from '../state/terminals.ts'

export function Terminal() {
  const app = useApp()
  const opened = takeOpenedTerminal()
  return (
    <Show when={app.worktree()}>
      {(worktree) => <TerminalView api={app.api} worktreeId={worktree().id} onError={app.fail} initialId={opened} />}
    </Show>
  )
}
