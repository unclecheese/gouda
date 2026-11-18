import { For, Show } from 'solid-js'
import { DEV_SERVER_LABELS, DEV_SERVER_TONES, devServerStatus } from '@gouda/plugin-terminal/client/dev-server-status.ts'
import { Icon, StatusDot, type IconName, type Tone } from '@gouda/ui/kit.tsx'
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
  { id: 'issue', icon: 'circle-dot', label: 'Issue', ready: true, hidden: (app) => !app.issueLinks(app.worktree()?.id).length && !app.showsIssues(app.worktree()?.projectId) },
  { id: 'changes', icon: 'changes', label: 'Changes', ready: true },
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
  { id: 'logs', icon: 'logs', label: 'Logs', ready: true },
  { id: 'preview', icon: 'globe', label: 'Preview', ready: true, hidden: () => !inTauri() },
  { id: 'api', icon: 'api', label: 'API', ready: false },
  { id: 'terminal', icon: 'terminal', label: 'Terminal', ready: true },
]

/** The tool on screen: a hidden tool gives way to the agent without forgetting the choice. */
export const shownTool = (app: App): Tool => {
  const tool = TOOLS.find((t) => t.id === app.tool())
  return !tool || tool.hidden?.(app) || tool.id === 'terminal' ? TOOLS[0]! : tool
}

/** Shows a tool: the terminal opens in its panel under the tool on screen, and any other takes the main panel. */
export const openTool = (app: App, id: ToolId) => (id === 'terminal' ? app.setUi({ terminalOpen: true, section: null }) : app.showTool(id))

const pressed = (app: App, tool: Tool) => (tool.id === 'terminal' ? app.ui.terminalOpen : shownTool(app).id === tool.id)

type ToolState = { tone: Tone; label: string }

function ToolButton(props: { tool: Tool; state?: ToolState }) {
  const app = useApp()
  const tool = props.tool
  const title = () => {
    const unavailable = tool.unavailable?.(app, app.worktree()?.id)
    if (unavailable) return unavailable
    if (!tool.ready) return `${tool.label} (coming soon)`
    return props.state ? `${tool.label}: ${props.state.label.toLowerCase()}` : tool.label
  }
  return (
    <button
      type="button"
      class="tool"
      title={title()}
      aria-pressed={pressed(app, tool)}
      data-active={pressed(app, tool) ? '' : undefined}
      disabled={!app.worktree() || tool.unavailable?.(app, app.worktree()?.id) != null}
      onClick={() => (tool.id === 'terminal' && app.ui.terminalOpen ? app.setUi('terminalOpen', false) : openTool(app, tool.id))}
    >
      <Icon name={tool.icon} size={16} />
      <Show when={props.state}>{(state) => <StatusDot tone={state().tone} />}</Show>
    </button>
  )
}

function DevServerButton(props: { tool: Tool; worktreeId: string }) {
  const app = useApp()
  const server = devServerStatus(app.api, () => props.worktreeId, app.fail)
  return <ToolButton tool={props.tool} state={{ tone: DEV_SERVER_TONES[server.state()], label: DEV_SERVER_LABELS[server.state()] }} />
}

export function ToolsRail() {
  const app = useApp()
  return (
    <nav class="tools" aria-label="Tools">
      <For each={TOOLS.filter((tool) => !tool.offRail && !tool.hidden?.(app))}>
        {(tool) => (
          <Show when={tool.id === 'dev-server' && app.worktree()?.id} fallback={<ToolButton tool={tool} />}>
            {(worktreeId) => <DevServerButton tool={tool} worktreeId={worktreeId()} />}
          </Show>
        )}
      </For>
    </nav>
  )
}
