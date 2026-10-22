import { For } from 'solid-js'
import { Icon, type IconName } from '@gouda/ui/kit.tsx'
import { useApp, type App } from '../state/app.tsx'
import { inTauri } from '../state/dialogs.ts'
import { hasPull } from '../state/stacks.ts'
import type { ToolId } from '../state/ui.ts'

type Tool = {
  id: ToolId
  icon: IconName
  label: string
  ready: boolean
  unavailable?(app: App, worktreeId: string | undefined): string | null
  hidden?(app: App): boolean
  /** Opened from elsewhere, so the rail has no button for it. */
  offRail?: boolean
}

export const TOOLS: Tool[] = [
  { id: 'agent', icon: 'agent', label: 'Agent', ready: true },
  {
    id: 'pr',
    icon: 'pr',
    label: 'Pull request',
    ready: true,
    unavailable: (app, worktreeId) => {
      const worktree = app.data.worktrees.find((w) => w.id === worktreeId)
      return worktree && hasPull(app, worktree) ? null : 'No pull request for this branch'
    },
  },
  { id: 'changes', icon: 'changes', label: 'Changes', ready: true },
  { id: 'docker', icon: 'docker', label: 'Docker', ready: true, hidden: (app) => !app.docker(app.worktree()?.id)?.total },
  { id: 'context', icon: 'context', label: 'Context', ready: true },
  { id: 'editor', icon: 'editor', label: 'Editor', ready: true },
  { id: 'database', icon: 'database', label: 'Database', ready: true, hidden: (app) => !app.database(app.worktree()?.id) },
  {
    id: 'workflows',
    icon: 'workflows',
    label: 'Workflows',
    ready: true,
    offRail: true,
    hidden: (app) => !app.workflowRuns(app.worktree()?.id) && !app.workflowEditors.shown(app.worktree()?.id ?? ''),
  },
  { id: 'dev-server', icon: 'server', label: 'Dev server', ready: true, hidden: (app) => !app.devServer(app.worktree()?.projectId) },
  { id: 'preview', icon: 'globe', label: 'Preview', ready: true, hidden: () => !inTauri() },
  { id: 'api', icon: 'api', label: 'API', ready: false },
  { id: 'terminal', icon: 'terminal', label: 'Terminal', ready: true },
]

/** The tool on screen: a hidden tool gives way to the agent without forgetting the choice. */
export const shownTool = (app: App): Tool => {
  const tool = TOOLS.find((t) => t.id === app.ui.tool)
  return !tool || tool.hidden?.(app) || tool.id === 'terminal' ? TOOLS[0]! : tool
}

/** Shows a tool: the terminal opens in its panel under the tool on screen, and any other takes the main panel. */
export const openTool = (app: App, id: ToolId) => app.setUi(id === 'terminal' ? { terminalOpen: true, section: null } : { tool: id, section: null })

const pressed = (app: App, tool: Tool) => (tool.id === 'terminal' ? app.ui.terminalOpen : shownTool(app).id === tool.id)

export function ToolsRail() {
  const app = useApp()
  return (
    <nav class="tools" aria-label="Tools">
      <For each={TOOLS.filter((tool) => !tool.offRail && !tool.hidden?.(app))}>
        {(tool) => (
          <button
            type="button"
            class="tool"
            title={tool.unavailable?.(app, app.worktree()?.id) ?? (tool.ready ? tool.label : `${tool.label} (coming soon)`)}
            aria-pressed={pressed(app, tool)}
            data-active={pressed(app, tool) ? '' : undefined}
            disabled={!app.worktree() || tool.unavailable?.(app, app.worktree()?.id) != null}
            onClick={() => (tool.id === 'terminal' && app.ui.terminalOpen ? app.setUi('terminalOpen', false) : openTool(app, tool.id))}
          >
            <Icon name={tool.icon} size={16} />
          </button>
        )}
      </For>
    </nav>
  )
}
