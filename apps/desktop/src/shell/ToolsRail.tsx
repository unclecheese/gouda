import { For } from 'solid-js'
import { Icon, type IconName } from '@gouda/ui/kit.tsx'
import { useApp, type App } from '../state/app.tsx'
import { inTauri } from '../state/dialogs.ts'
import type { ToolId } from '../state/ui.ts'

type Tool = { id: ToolId; icon: IconName; label: string; ready: boolean; unavailable?(app: App, worktreeId: string | undefined): string | null; hidden?(app: App): boolean }

export const TOOLS: Tool[] = [
  { id: 'agent', icon: 'agent', label: 'Agent', ready: true },
  { id: 'pr', icon: 'pr', label: 'Pull request', ready: true, unavailable: (app, worktreeId) => (app.data.prs[worktreeId ?? ''] ? null : 'No pull request for this branch') },
  { id: 'changes', icon: 'changes', label: 'Changes', ready: true },
  { id: 'notes', icon: 'notes', label: 'Notes', ready: true },
  { id: 'docker', icon: 'docker', label: 'Docker', ready: true, hidden: (app) => !app.docker(app.worktree()?.id)?.total },
  { id: 'context', icon: 'context', label: 'Context', ready: true },
  { id: 'editor', icon: 'editor', label: 'Editor', ready: true },
  { id: 'database', icon: 'database', label: 'Database', ready: true, hidden: (app) => !app.database(app.worktree()?.id) },
  {
    id: 'workflows',
    icon: 'workflows',
    label: 'Workflows',
    ready: true,
    hidden: (app) => !app.workflowRuns(app.worktree()?.id) && !app.workflowEditors.shown(app.worktree()?.id ?? ''),
  },
  { id: 'dev-server', icon: 'server', label: 'Dev server', ready: true, hidden: (app) => !app.devServer(app.worktree()?.projectId) },
  { id: 'preview', icon: 'globe', label: 'Preview', ready: true, hidden: () => !inTauri() },
  { id: 'api', icon: 'api', label: 'API', ready: false },
  { id: 'terminal', icon: 'terminal', label: 'Terminal', ready: true },
]

/** The tool on screen: a hidden tool gives way to the agent without forgetting the choice. */
export const shownTool = (app: App): Tool => {
  const tool = TOOLS.find((t) => t.id === app.ui.tool)!
  return tool.hidden?.(app) ? TOOLS[0]! : tool
}

export function ToolsRail() {
  const app = useApp()
  return (
    <nav class="tools" aria-label="Tools">
      <For each={TOOLS.filter((tool) => !tool.hidden?.(app))}>
        {(tool) => (
          <button
            type="button"
            class="tool"
            title={tool.unavailable?.(app, app.worktree()?.id) ?? (tool.ready ? tool.label : `${tool.label} (coming soon)`)}
            aria-pressed={shownTool(app).id === tool.id}
            data-active={shownTool(app).id === tool.id ? '' : undefined}
            disabled={!app.worktree() || tool.unavailable?.(app, app.worktree()?.id) != null}
            onClick={() => app.setUi({ tool: tool.id, section: null })}
          >
            <Icon name={tool.icon} size={16} />
          </button>
        )}
      </For>
    </nav>
  )
}
