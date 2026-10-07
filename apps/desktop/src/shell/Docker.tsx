import { Show } from 'solid-js'
import { DockerSection } from '@gouda/plugin-docker/client/DockerSection.tsx'
import { DockerTool as Tool } from '@gouda/plugin-docker/client/DockerTool.tsx'
import { useApp } from '../state/app.tsx'
import { openTerminal } from '../state/terminals.ts'

export function Docker() {
  const app = useApp()
  const prefs = {
    get confirmDestructive() {
      return app.settings()?.dockerConfirmDestructive !== false
    },
    get showStopped() {
      return app.settings()?.dockerShowStopped !== false
    },
  }
  return <DockerSection api={app.api} prefs={prefs} onNotify={(message) => app.notify('info', message)} />
}

export function DockerTool() {
  const app = useApp()
  return (
    <Show when={app.worktree()}>
      {(worktree) => (
        <Tool
          api={app.api}
          worktreeId={worktree().id}
          onNotify={(message) => app.notify('info', message)}
          onOpenShell={(command, title) => void openTerminal(app, worktree().id, { command, title })}
        />
      )}
    </Show>
  )
}
