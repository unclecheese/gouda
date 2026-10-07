import { onCleanup, Show } from 'solid-js'
import { AgentView } from '@gouda/plugin-agents/client/AgentView.tsx'
import { createTranscripts } from '@gouda/plugin-agents/client/transcripts.ts'
import { useApp } from '../state/app.tsx'
import { closeSession, newSession } from '../state/sessions.ts'
import { openWorkflowRun } from './Workflows.tsx'

export function createAgentTranscripts() {
  const app = useApp()
  const transcripts = createTranscripts(app.api)
  onCleanup(transcripts.dispose)
  return transcripts
}

export function Agent(props: { transcripts: ReturnType<typeof createTranscripts> }) {
  const app = useApp()
  return (
    <Show when={app.worktree()}>
      {(worktree) => (
        <AgentView
          api={app.api}
          transcripts={props.transcripts}
          drafts={app.drafts}
          worktreeName={worktree().name}
          worktreePath={worktree().path}
          sessions={app.sessionsFor(worktree().id)}
          activeId={app.session()?.id ?? null}
          onSelect={(id) => app.setUi('sessionByWorktree', worktree().id, id)}
          onNew={() => void newSession(app)}
          onClose={(id) => void closeSession(app, id)}
          onOpenOrigin={(session) => session.origin && openWorkflowRun(app, session.worktreeId, session.origin.runId)}
          onError={app.fail}
        />
      )}
    </Show>
  )
}
