import { Show } from 'solid-js'
import { DatabaseView, type DatabaseContainers } from '@gouda/plugin-database/client/DatabaseView.tsx'
import { isActive, type DockerContainerSummary } from '@gouda/plugin-docker/contract.ts'
import { useApp, type App } from '../state/app.tsx'
import { addToMessage } from '../state/sessions.ts'

/** Starts the worktree's stopped containers: each compose project with one stopped as a whole, and any other container on its own. */
async function startContainers(app: App, worktreeId: string): Promise<void> {
  const stopped = (await app.api.get<DockerContainerSummary[]>(`/v1/worktrees/${worktreeId}/containers`)).filter((c) => !isActive(c))
  const projects = new Set(stopped.flatMap((c) => (c.composeProject ? [c.composeProject] : [])))
  await Promise.all([
    ...[...projects].map((project) => app.api.post('/v1/docker/compose/action', { project, action: 'start' })),
    ...stopped.filter((c) => !c.composeProject).map((c) => app.api.post(`/v1/docker/containers/${c.id}/action`, { action: 'start' })),
  ])
}

/** The worktree's containers as the Database tool sees them, counted from the Docker summaries. */
const containers = (app: App, worktreeId: string): DatabaseContainers => ({
  get running() {
    return app.docker(worktreeId)?.running ?? 0
  },
  get stopped() {
    const summary = app.docker(worktreeId)
    return summary ? summary.total - summary.running : 0
  },
  start: () => startContainers(app, worktreeId),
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
