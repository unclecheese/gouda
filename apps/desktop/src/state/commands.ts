import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { Command } from '@gouda/ui/palette/commands.ts'
import { SECTIONS } from '../shell/SectionsRail.tsx'
import { shownTool, TOOLS } from '../shell/ToolsRail.tsx'
import type { App, ShellContext } from './app.tsx'
import { canStartSession, endSession, startSession } from './sessions.ts'
import { archiveWorktree } from './worktrees.ts'
import type { ToolId } from './ui.ts'

const TOOL_SHORTCUTS: Partial<Record<ToolId, string>> = { editor: '⌘⇧E', database: '⌘⇧J' }

/** Tools whose plugin contributes its own Open command. */
const PLUGIN_OPENED: ReadonlySet<ToolId> = new Set(['pr', 'notes', 'context'])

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
    {
      kind: 'action',
      id: 'resume-session',
      title: 'Resume session…',
      keywords: ['claude', 'agent'],
      when: (ctx) => canStartSession(ctx.worktree),
      run: (ctx) => ctx.app.setUi('resumeWorktreeId', ctx.worktree!.id),
    },
    {
      kind: 'action',
      id: 'close-session',
      title: 'Close session',
      keywords: ['claude', 'agent'],
      shortcut: '⌘W',
      when: (ctx) => ctx.session != null,
      run: (ctx) => endSession(ctx.app, ctx.session!.id),
    },
    ...TOOLS.filter((tool) => tool.ready && !PLUGIN_OPENED.has(tool.id)).map((tool): Command<ShellContext> => ({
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
      id: 'new-worktree',
      title: 'New worktree…',
      keywords: ['branch', 'create'],
      when: (ctx) => ctx.project != null,
      run: (ctx) => ctx.app.setUi('newWorktreeProjectId', ctx.project!.id),
    },
    {
      kind: 'action',
      id: 'archive-worktree',
      title: 'Archive worktree',
      keywords: ['branch', 'remove'],
      when: (ctx) => ctx.worktree != null && ctx.worktree.archivedAt == null && ctx.worktree.provisioning == null,
      // The palette closes first: archiving may ask about containers or uncommitted work in its own dialogs.
      run: (ctx) => void archiveWorktree(ctx.app, ctx.worktree!),
    },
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

/** Switch project… and Switch worktree…, a row for each project and each live worktree of the selected one. */
export function navigationCommands(projects: readonly Project[], worktrees: readonly Worktree[]): Command<ShellContext>[] {
  return [
    { kind: 'group', id: 'switch-project', title: 'Switch project…', keywords: ['go'], when: (ctx) => ctx.app.data.projects.length > 0 },
    ...projects.map((project): Command<ShellContext> => ({
      kind: 'action',
      id: `switch-project.${project.id}`,
      title: project.name,
      parentId: 'switch-project',
      run: (ctx) => ctx.app.setUi({ projectId: project.id, section: null }),
    })),
    { kind: 'group', id: 'switch-worktree', title: 'Switch worktree…', keywords: ['branch', 'go'], when: (ctx) => ctx.project != null },
    ...worktrees.filter((worktree) => worktree.archivedAt == null).map((worktree): Command<ShellContext> => ({
      kind: 'action',
      id: `switch-worktree.${worktree.id}`,
      title: worktree.name,
      keywords: [worktree.branch],
      hint: worktree.branch,
      parentId: 'switch-worktree',
      when: (ctx) => ctx.project?.id === worktree.projectId,
      run: (ctx) => {
        ctx.app.setUi('worktreeByProject', worktree.projectId, worktree.id)
        ctx.app.setUi('section', null)
      },
    })),
  ]
}

/** The selection on screen now, which the palette captures when it opens. */
export function shellContext(app: App): ShellContext {
  return { app, project: app.project(), worktree: app.worktree(), session: app.session(), tool: shownTool(app).id }
}

/** Runs the palette action `id` outside the palette, as a shortcut does: not when it's hidden, and a failure toasts. */
export async function runCommand(app: App, id: string): Promise<void> {
  const command = app.commands.commands().find((c) => c.id === id)
  const ctx = shellContext(app)
  if (command?.kind !== 'action' || command.when?.(ctx) === false) return
  try {
    await command.run(ctx)
  } catch (error) {
    app.fail(error)
  }
}
