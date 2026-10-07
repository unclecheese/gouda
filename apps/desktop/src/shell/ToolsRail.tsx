import { For } from 'solid-js'
import { Icon, type IconName } from '@gouda/ui/kit.tsx'
import { useApp, type App } from '../state/app.tsx'
import type { ToolId } from '../state/ui.ts'

type Tool = { id: ToolId; icon: IconName; label: string; ready: boolean; unavailable?(app: App): string | null }

export const TOOLS: Tool[] = [
  { id: 'agent', icon: 'agent', label: 'Agent', ready: true },
  { id: 'pr', icon: 'pr', label: 'Pull request', ready: true, unavailable: (app) => (app.data.prs[app.worktree()?.id ?? ''] ? null : 'No pull request for this branch') },
  { id: 'changes', icon: 'changes', label: 'Changes', ready: true },
  { id: 'notes', icon: 'notes', label: 'Notes', ready: true },
  { id: 'docker', icon: 'docker', label: 'Docker', ready: true },
  { id: 'context', icon: 'context', label: 'Context', ready: false },
  { id: 'editor', icon: 'editor', label: 'Editor', ready: false },
  { id: 'database', icon: 'database', label: 'Database', ready: false },
  { id: 'api', icon: 'api', label: 'API', ready: false },
  { id: 'terminal', icon: 'terminal', label: 'Terminal', ready: true },
]

export function ToolsRail() {
  const app = useApp()
  return (
    <nav class="tools" aria-label="Tools">
      <For each={TOOLS.filter((tool) => tool.id !== 'docker' || app.docker(app.worktree()?.id)?.total)}>
        {(tool) => (
          <button
            type="button"
            class="tool"
            title={tool.unavailable?.(app) ?? (tool.ready ? tool.label : `${tool.label} (coming soon)`)}
            aria-pressed={app.ui.tool === tool.id}
            data-active={app.ui.tool === tool.id ? '' : undefined}
            disabled={!app.worktree() || tool.unavailable?.(app) != null}
            onClick={() => app.setUi({ tool: tool.id, section: null })}
          >
            <Icon name={tool.icon} size={16} />
          </button>
        )}
      </For>
    </nav>
  )
}
