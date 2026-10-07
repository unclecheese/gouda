import { Show } from 'solid-js'
import { WorkflowsSection } from '@gouda/plugin-workflows/client/WorkflowsSection.tsx'
import { WorkflowsTool as Tool } from '@gouda/plugin-workflows/client/WorkflowsTool.tsx'
import { useApp } from '../state/app.tsx'

export function Workflows() {
  const app = useApp()
  const openRun = (worktreeId: string) => {
    const worktree = app.data.worktrees.find((w) => w.id === worktreeId)
    if (!worktree) return
    app.noteWorkflowRun(worktreeId)
    app.setUi('projectId', worktree.projectId)
    app.setUi('worktreeByProject', worktree.projectId, worktree.id)
    app.setUi({ tool: 'workflows', section: null })
  }
  return (
    <WorkflowsSection
      api={app.api}
      worktreeId={app.worktree()?.id ?? null}
      worktreeName={(id) => app.data.worktrees.find((w) => w.id === id)?.name}
      onOpenRun={openRun}
      onError={app.fail}
    />
  )
}

export function WorkflowsTool() {
  const app = useApp()
  return <Show when={app.worktree()?.id} keyed>{(id) => <Tool api={app.api} worktreeId={id} onError={app.fail} />}</Show>
}
