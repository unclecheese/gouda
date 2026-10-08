import { Show } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { answerRequest } from '@gouda/plugin-agents/client/api.ts'
import { Transcript } from '@gouda/plugin-agents/client/Transcript.tsx'
import type { Transcripts } from '@gouda/plugin-agents/client/transcripts.ts'
import type { StepSessions } from '@gouda/plugin-workflows/client/steps/bodies.ts'
import { rememberRun } from '@gouda/plugin-workflows/client/view-state.ts'
import { WorkflowsSection } from '@gouda/plugin-workflows/client/WorkflowsSection.tsx'
import { WorkflowsTool as Tool } from '@gouda/plugin-workflows/client/WorkflowsTool.tsx'
import { useApp, type App } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { createWorktreeFiles } from '../state/worktree-files.ts'

const worktreeOf = (app: App, id: string) => app.data.worktrees.find((w) => w.id === id)

/** Takes you to a worktree's Workflows tool, showing the run when one is named. */
export function openWorkflowRun(app: App, worktreeId: string, runId?: string): void {
  const worktree = worktreeOf(app, worktreeId)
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
      worktreeName={(id) => worktreeOf(app, id)?.name}
      onOpenRun={(worktreeId) => openWorkflowRun(app, worktreeId)}
    />
  )
}

export function WorkflowsTool(props: { transcripts: Transcripts }) {
  const app = useApp()
  const files = createWorktreeFiles(app, () => app.worktree()?.id)
  const open = (session: Session) => {
    app.setUi('sessionByWorktree', session.worktreeId, session.id)
    app.setUi({ tool: 'agent', section: null })
  }
  const sessions: StepSessions = {
    list: () => app.data.sessions,
    view: (session) => (
      <Transcript
        session={session}
        root={worktreeOf(app, session.worktreeId)?.path ?? ''}
        records={props.transcripts.records(session.id)}
        files={session.worktreeId === app.worktree()?.id ? files() : undefined}
        onAnswer={(requestId, resolution) => void answerRequest(app.api, session.id, requestId, resolution).catch(app.fail)}
        onPeek={(target) => {
          app.peeks.open(session.worktreeId, target)
          open(session)
        }}
        onOpenUrl={(url) => void openExternal(url).catch(app.fail)}
      />
    ),
    open,
  }
  return <Show when={app.worktree()?.id} keyed>{(id) => <Tool api={app.api} worktreeId={id} sessions={sessions} onError={app.fail} />}</Show>
}
