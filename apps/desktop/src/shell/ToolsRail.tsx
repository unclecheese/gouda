import { For } from 'solid-js'
import { Icon, type IconName } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import type { ToolId } from '../state/ui.ts'

export const TOOLS: Array<{ id: ToolId; icon: IconName; label: string; ready: boolean }> = [
  { id: 'agent', icon: 'agent', label: 'Agent', ready: true },
  { id: 'pr', icon: 'pr', label: 'Pull request', ready: false },
  { id: 'changes', icon: 'changes', label: 'Changes', ready: true },
  { id: 'notes', icon: 'notes', label: 'Notes', ready: false },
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
            title={tool.ready ? tool.label : `${tool.label} (coming soon)`}
            aria-pressed={app.ui.tool === tool.id}
            data-active={app.ui.tool === tool.id ? '' : undefined}
            disabled={!app.worktree()}
            onClick={() => app.setUi({ tool: tool.id, section: null })}
          >
            <Icon name={tool.icon} size={16} />
          </button>
        )}
      </For>
    </nav>
  )
}
