import { WorkflowsSection } from '@gouda/plugin-workflows/client/WorkflowsSection.tsx'
import { useApp } from '../state/app.tsx'

export function Workflows() {
  const app = useApp()
  return <WorkflowsSection api={app.api} worktreeId={app.worktree()?.id ?? null} />
}
