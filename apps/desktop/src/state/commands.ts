import type { Command } from '@gouda/ui/palette/commands.ts'
import { SECTIONS } from '../shell/SectionsRail.tsx'
import { TOOLS } from '../shell/ToolsRail.tsx'
import type { ShellContext } from './app.tsx'
import { canStartSession, startSession } from './sessions.ts'
import type { ToolId } from './ui.ts'

const TOOL_SHORTCUTS: Partial<Record<ToolId, string>> = { pr: '⌘⇧R', notes: '⌘⇧D', context: '⌘⇧X', editor: '⌘⇧E', database: '⌘⇧J' }

/** The shell's own palette commands: tools, sections, sessions and settings. */
export function coreCommands(): Command<ShellContext>[] {
  return [
    {
      kind: 'action',
      id: 'new-session',
      title: 'New session',
      keywords: ['claude', 'agent'],
      shortcut: '⌘T',
      when: (ctx) => canStartSession(ctx.worktree),
      run: (ctx) => startSession(ctx.app, ctx.worktree!),
    },
    ...TOOLS.filter((tool) => tool.ready).map((tool): Command<ShellContext> => ({
      kind: 'action',
      id: `tool.${tool.id}`,
      title: `Open ${tool.label}`,
      keywords: ['tool'],
      shortcut: TOOL_SHORTCUTS[tool.id],
      when: (ctx) => ctx.worktree != null && !tool.hidden?.(ctx.app) && tool.unavailable?.(ctx.app) == null,
      run: (ctx) => ctx.app.setUi({ tool: tool.id, section: null }),
    })),
    ...SECTIONS.map((section): Command<ShellContext> => ({
      kind: 'action',
      id: `section.${section.id}`,
      title: `Show ${section.name ?? section.label}`,
      keywords: ['section', section.label],
      when: (ctx) => ctx.project != null,
      run: (ctx) => ctx.app.setUi('section', section.id),
    })),
    {
      kind: 'action',
      id: 'settings',
      title: 'Open settings',
      keywords: ['preferences'],
      shortcut: '⌘,',
      run: (ctx) => ctx.app.setUi('settingsOpen', true),
    },
    {
      kind: 'action',
      id: 'project-settings',
      title: 'Project settings…',
      when: (ctx) => ctx.project != null,
      run: (ctx) => ctx.app.setUi('projectSettingsId', ctx.project!.id),
    },
  ]
}
