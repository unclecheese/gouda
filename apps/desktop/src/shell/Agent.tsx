import { onCleanup, Show } from 'solid-js'
import { AgentView } from '@gouda/plugin-agents/client/AgentView.tsx'
import type { PeekControls } from '@gouda/plugin-agents/client/peek.ts'
import { createTranscripts } from '@gouda/plugin-agents/client/transcripts.ts'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { useApp } from '../state/app.tsx'
import { attachSource } from '../state/attach.ts'
import { openExternal, revealFile } from '../state/dialogs.ts'
import { openInEditor } from '../state/editor.ts'
import { branchPrompt, branchQueued, canStartSession, closeSession, forkSession, newSession, startFirstSession } from '../state/sessions.ts'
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
  const worktreeId = () => app.worktree()?.id ?? ''
  const attach = attachSource()
  const peek: PeekControls = {
    ...app.peeks.of(worktreeId),
    read: (path) => app.api.get<LocalFile>(`/v1/worktrees/${worktreeId()}/editor/local-file?path=${encodeURIComponent(path)}`),
    image: (path) => app.api.blob(`/v1/worktrees/${worktreeId()}/editor/local-image?path=${encodeURIComponent(path)}`),
    openInEditor: (path, line) => openInEditor(app, { path, line }),
    reveal: (path) => void revealFile(path).catch(app.fail),
  }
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
          onStart={canStartSession(worktree()) ? () => startFirstSession(app, worktree()) : undefined}
          onClose={(id) => void closeSession(app, id)}
          onFork={(id) => void forkSession(app, id).catch(app.fail)}
          onBranch={(id, promptId) => void branchQueued(app, id, promptId).catch(app.fail)}
          onBranchPrompt={(id, text, files) => branchPrompt(app, id, text, files)}
          onOpenOrigin={(session) => session.origin?.kind === 'workflow' && openWorkflowRun(app, session.worktreeId, session.origin.runId)}
          onError={app.fail}
          peek={peek}
          onOpenUrl={(url) => void openExternal(url).catch(app.fail)}
          files={attach}
        />
      )}
    </Show>
  )
}
