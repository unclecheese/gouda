import { Show } from 'solid-js'
import { DatabaseView, type DatabaseContainers } from '@gouda/plugin-database/client/DatabaseView.tsx'
import { startStopped } from '@gouda/plugin-docker/client/api.ts'
import { useApp, type App } from '../state/app.tsx'
import { addToMessage } from '../state/sessions.ts'

/** The worktree's containers as the Database tool sees them, counted from the Docker summaries. */
const containers = (app: App, worktreeId: string): DatabaseContainers => ({
  get running() {
    return app.docker(worktreeId)?.running ?? 0
  },
  get stopped() {
    const summary = app.docker(worktreeId)
    return summary ? summary.total - summary.running : 0
  },
  start: () => startStopped(app.api, worktreeId),
})

export function Database() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => (
        <DatabaseView
          api={app.api}
          worktreeId={worktreeId}
          projectId={app.worktree()?.projectId ?? ''}
          containers={containers(app, worktreeId)}
          onOpenSettings={() => app.setUi({ projectSettingsId: app.worktree()?.projectId ?? null, projectSettingsSection: 'database' })}
          onAskClaude={(text) => addToMessage(app, worktreeId, text)}
        />
      )}
    </Show>
  )
}
