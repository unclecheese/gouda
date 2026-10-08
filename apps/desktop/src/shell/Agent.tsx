import { onCleanup, Show } from 'solid-js'
import { AgentView } from '@gouda/plugin-agents/client/AgentView.tsx'
import { createTranscripts } from '@gouda/plugin-agents/client/transcripts.ts'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { useApp } from '../state/app.tsx'
import { openExternal, revealFile } from '../state/dialogs.ts'
import { openInEditor } from '../state/editor.ts'
import { closeSession, newSession } from '../state/sessions.ts'
import { createWorktreeFiles } from '../state/worktree-files.ts'
import { openWorkflowRun } from './Workflows.tsx'

export function createAgentTranscripts() {
  const app = useApp()
  const transcripts = createTranscripts(app.api)
  onCleanup(transcripts.dispose)
  return transcripts
}

export function Agent(props: { transcripts: ReturnType<typeof createTranscripts> }) {
  const app = useApp()
  const files = createWorktreeFiles(app, () => {
    const id = app.worktree()?.id
    return id && app.sessionsFor(id).length ? id : undefined
  })
  return (
    <Show when={app.worktree()}>
      {(worktree) => (
        <AgentView
          api={app.api}
          transcripts={props.transcripts}
          drafts={app.drafts}
          worktreeId={worktree().id}
          worktreeName={worktree().name}
          worktreePath={worktree().path}
          worktreeFiles={files()}
          sessions={app.sessionsFor(worktree().id)}
          activeId={app.session()?.id ?? null}
          onSelect={(id) => app.setUi('sessionByWorktree', worktree().id, id)}
          onNew={() => void newSession(app)}
          onClose={(id) => void closeSession(app, id)}
          onOpenOrigin={(session) => session.origin && openWorkflowRun(app, session.worktreeId, session.origin.runId)}
          onError={app.fail}
          peek={app.peeks.get(worktree().id)}
          onPeek={(target) => app.peeks.open(worktree().id, target)}
          onClosePeek={() => app.peeks.close(worktree().id)}
          onReloadPeek={() => app.peeks.reload(worktree().id)}
          onPeekBack={() => app.peeks.back(worktree().id)}
          onPeekForward={() => app.peeks.forward(worktree().id)}
          readFile={(path) => app.api.get<LocalFile>(`/v1/worktrees/${worktree().id}/editor/local-file?path=${encodeURIComponent(path)}`)}
          onOpenInEditor={(path, line) => openInEditor(app, { path, line })}
          onReveal={(path) => void revealFile(path).catch(app.fail)}
          peekWidth={app.peeks.width()}
          onPeekWidth={app.peeks.setWidth}
          onOpenUrl={(url) => void openExternal(url).catch(app.fail)}
        />
      )}
    </Show>
  )
}
