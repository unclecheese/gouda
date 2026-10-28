import { createSignal, onCleanup, Show } from 'solid-js'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import { answerRequest } from '@gouda/plugin-agents/client/api.ts'
import { Transcript } from '@gouda/plugin-agents/client/Transcript.tsx'
import type { Transcripts } from '@gouda/plugin-agents/client/transcripts.ts'
import type { LoadedWorkflow, WorkflowRef, WorkflowSource, WorkflowValue } from '@gouda/plugin-workflows/contract.ts'
import { startRun } from '@gouda/plugin-workflows/client/api.ts'
import { workflowCommands } from '@gouda/plugin-workflows/client/commands.ts'
import { NewWorkflowDialog } from '@gouda/plugin-workflows/client/NewWorkflowDialog.tsx'
import { StartDialog } from '@gouda/plugin-workflows/client/StartDialog.tsx'
import type { HostNavigation, StepSessions } from '@gouda/plugin-workflows/client/steps/bodies.ts'
import { rememberRun } from '@gouda/plugin-workflows/client/view-state.ts'
import { WorkflowsSection } from '@gouda/plugin-workflows/client/WorkflowsSection.tsx'
import { WorkflowsTool as Tool } from '@gouda/plugin-workflows/client/WorkflowsTool.tsx'
import { useApp, type App, type ShellContext } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { createWorktreeFiles } from '../state/worktree-files.ts'

const worktreeOf = (app: App, id: string) => app.data.worktrees.find((w) => w.id === id)

/** Selects the worktree in its project. */
function selectWorktree(app: App, worktree: Worktree): void {
  app.setUi('projectId', worktree.projectId)
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
}

/** Selects the worktree with its Workflows tool in front. */
function showWorkflows(app: App, worktree: Worktree): void {
  selectWorktree(app, worktree)
  app.showTool('workflows')
}

/** Takes you to a worktree, such as one a workflow step made. */
export function openWorktree(app: App, worktreeId: string): void {
  const worktree = worktreeOf(app, worktreeId)
  if (!worktree) return
  selectWorktree(app, worktree)
  app.setUi('section', null)
}

/** Notes a run started in the worktree, so its Workflows tool shows, on that run, without going there. */
export function keepWorkflowRun(app: App, worktreeId: string, runId: string): void {
  rememberRun(worktreeId, runId)
  app.noteWorkflowRun(worktreeId)
}

/** Takes you to a worktree's Workflows tool, showing the run when one is named. */
export function openWorkflowRun(app: App, worktreeId: string, runId?: string): void {
  const worktree = worktreeOf(app, worktreeId)
  if (!worktree) return
  if (runId) keepWorkflowRun(app, worktreeId, runId)
  else app.noteWorkflowRun(worktreeId)
  showWorkflows(app, worktree)
}

/** Takes you to a worktree's Workflows tool, with the workflow file open to edit. */
export function editWorkflow(app: App, worktreeId: string, ref: WorkflowRef): void {
  showEditor(app, worktreeId, () => app.workflowEditors.open(worktreeId, ref))
}

/** Takes you to a worktree's Workflows tool, where Claude drafts a new workflow from `description`. Its file is written once the draft is applied or saved. */
export function draftWorkflow(app: App, worktreeId: string, unwritten: WorkflowSource, description: string): void {
  showEditor(app, worktreeId, () => app.workflowEditors.draft(worktreeId, unwritten).claude.ask(description, false, unwritten.definition?.name))
}

function showEditor(app: App, worktreeId: string, open: () => void): void {
  const worktree = worktreeOf(app, worktreeId)
  if (!worktree) return
  open()
  showWorkflows(app, worktree)
}

/** Where a workflow's runs and worktrees take you in the shell. */
const hostNavigation = (app: App): HostNavigation => ({
  openRun: (worktreeId, runId) => openWorkflowRun(app, worktreeId, runId),
  worktreeName: (worktreeId) => worktreeOf(app, worktreeId)?.name,
  openWorktree: (worktreeId) => openWorktree(app, worktreeId),
  editWorkflow: (worktreeId, ref) => editWorkflow(app, worktreeId, ref),
  draftWorkflow: (worktreeId, unwritten, description) => draftWorkflow(app, worktreeId, unwritten, description),
})

export function Workflows() {
  const app = useApp()
  return (
    <WorkflowsSection
      api={app.api}
      worktreeId={app.worktree()?.id ?? null}
      projectId={app.worktree()?.projectId ?? null}
      navigation={hostNavigation(app)}
    />
  )
}

export function WorkflowsTool(props: { transcripts: Transcripts }) {
  const app = useApp()
  const files = createWorktreeFiles(app, () => app.worktree()?.id)
  const open = (session: Session) => {
    app.setUi('sessionByWorktree', session.worktreeId, session.id)
    app.showTool('agent')
  }
  const sessions: StepSessions = {
    list: () => app.data.sessions,
    view: (session) => (
      <Transcript
        api={app.api}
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
  return (
    <Show when={app.worktree()?.id} keyed>
      {(id) => (
        <Tool
          api={app.api}
          worktreeId={id}
          sessions={sessions}
          navigation={hostNavigation(app)}
          editors={app.workflowEditors}
          onError={app.fail}
        />
      )}
    </Show>
  )
}

/**
 * The Workflows palette commands. A workflow picked in Start workflow… opens its start dialog, and its
 * run opens in the Workflows tool. New workflow… asks for a place and a name, and it and Edit workflow…
 * open the file in the Workflows tool.
 */
export function WorkflowsCommands() {
  const app = useApp()
  const [starting, setStarting] = createSignal<{ worktreeId: string; workflow: LoadedWorkflow } | null>(null)
  const [creating, setCreating] = createSignal<string | null>(null)
  onCleanup(app.commands.register(...workflowCommands<ShellContext>({
    api: app.api,
    start: (ctx, workflow) => setStarting({ worktreeId: ctx.worktree!.id, workflow }),
    create: (ctx) => setCreating(ctx.worktree!.id),
    edit: (ctx, ref) => editWorkflow(app, ctx.worktree!.id, ref),
  })))
  const start = async (worktreeId: string, workflow: LoadedWorkflow, inputs: Record<string, WorkflowValue>) => {
    const run = await startRun(app.api, worktreeId, workflow, inputs)
    openWorkflowRun(app, worktreeId, run.id)
  }
  return (
    <>
      <Show when={starting()} keyed>
        {(pick) => <StartDialog workflow={pick.workflow} start={(inputs) => start(pick.worktreeId, pick.workflow, inputs)} onClose={() => setStarting(null)} />}
      </Show>
      <Show when={creating()} keyed>
        {(worktreeId) => (
          <NewWorkflowDialog
            api={app.api}
            worktreeId={worktreeId}
            onCreated={(source, description) => (description ? draftWorkflow(app, worktreeId, source, description) : editWorkflow(app, worktreeId, { layer: source.layer, file: source.file }))}
            onClose={() => setCreating(null)}
          />
        )}
      </Show>
    </>
  )
}
