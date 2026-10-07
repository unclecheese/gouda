import { Show } from 'solid-js'
import { Transcript } from '@gouda/plugin-agents/client/Transcript.tsx'
import type { Transcripts } from '@gouda/plugin-agents/client/transcripts.ts'
import type { StepSessions } from '@gouda/plugin-workflows/client/steps/bodies.ts'
import { rememberRun } from '@gouda/plugin-workflows/client/view-state.ts'
import { WorkflowsSection } from '@gouda/plugin-workflows/client/WorkflowsSection.tsx'
import { WorkflowsTool as Tool } from '@gouda/plugin-workflows/client/WorkflowsTool.tsx'
import { useApp, type App } from '../state/app.tsx'

/** Takes you to a worktree's Workflows tool, showing the run when one is named. */
export function openWorkflowRun(app: App, worktreeId: string, runId?: string): void {
  const worktree = app.data.worktrees.find((w) => w.id === worktreeId)
  if (!worktree) return
  if (runId) rememberRun(worktreeId, runId)
  app.noteWorkflowRun(worktreeId)
  app.setUi('projectId', worktree.projectId)
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.setUi({ tool: 'workflows', section: null })
}

export function Workflows() {
  const app = useApp()
  return (
    <WorkflowsSection
      api={app.api}
      worktreeId={app.worktree()?.id ?? null}
      worktreeName={(id) => app.data.worktrees.find((w) => w.id === id)?.name}
      onOpenRun={(worktreeId) => openWorkflowRun(app, worktreeId)}
      onError={app.fail}
    />
  )
}

export function WorkflowsTool(props: { transcripts: Transcripts }) {
  const app = useApp()
  const sessions: StepSessions = {
    list: () => app.data.sessions,
    view: (session) => (
      <Transcript
        session={session}
        root={app.data.worktrees.find((w) => w.id === session.worktreeId)?.path ?? ''}
        records={props.transcripts.records(session.id)}
        onAnswer={(requestId, resolution) => void app.api.post(`/v1/sessions/${session.id}/requests/${requestId}`, resolution).catch(app.fail)}
      />
    ),
    open: (session) => {
      app.setUi('sessionByWorktree', session.worktreeId, session.id)
      app.setUi({ tool: 'agent', section: null })
    },
  }
  return <Show when={app.worktree()?.id} keyed>{(id) => <Tool api={app.api} worktreeId={id} sessions={sessions} onError={app.fail} />}</Show>
}
