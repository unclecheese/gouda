import { isLive, switchBlocked, type Project, type Worktree } from '@gouda/protocol/domain.ts'
import { agentCommands } from '@gouda/plugin-agents/client/commands.ts'
import { apiCommands } from '@gouda/plugin-api/client/commands.ts'
import { canFork } from '@gouda/plugin-agents/client/SessionTabs.tsx'
import { editorCommands } from '@gouda/plugin-editor/client/commands.ts'
import { githubCommands } from '@gouda/plugin-github/client/commands.ts'
import { notesCommands } from '@gouda/plugin-notes/client/commands.ts'
import type { Command } from '@gouda/ui/palette/commands.ts'
import { SECTIONS } from '../shell/SectionsRail.tsx'
import { openTool, shownTool, TOOLS } from '../shell/ToolsRail.tsx'
import type { App, ShellContext } from './app.tsx'
import { createInEditor, deleteInEditor, findInFiles, openInEditor, renameInEditor } from './editor.ts'
import { canStartSession, endSession, forkSession, startSession } from './sessions.ts'
import { archiveWorktree } from './worktrees.ts'
import type { ToolId } from './ui.ts'

/** Tools whose plugin contributes its own Open command. */
const PLUGIN_OPENED: ReadonlySet<ToolId> = new Set(['pr', 'context'])

/** The shell's own palette commands: tools, sections, sessions and settings. */
export function coreCommands(): Command<ShellContext>[] {
  return [
    {
      kind: 'action',
      id: 'new-session',
      title: 'New session',
      keywords: ['claude', 'agent'],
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
      id: 'fork-session',
      title: 'Fork session',
      keywords: ['claude', 'agent', 'branch', 'copy'],
      when: (ctx) => ctx.session != null && canFork(ctx.session) && canStartSession(ctx.worktree),
      run: (ctx) => forkSession(ctx.app, ctx.session!.id),
    },
    {
      kind: 'action',
      id: 'close-session',
      title: 'Close session',
      keywords: ['claude', 'agent'],
      when: (ctx) => ctx.session != null,
      run: (ctx) => endSession(ctx.app, ctx.session!.id),
    },
    ...TOOLS.filter((tool) => tool.ready && !PLUGIN_OPENED.has(tool.id)).map((tool): Command<ShellContext> => ({
      kind: 'action',
      id: `tool.${tool.id}`,
      title: `Open ${tool.label}`,
      keywords: ['tool'],
      when: (ctx) => ctx.worktree != null && !tool.hidden?.(ctx.app) && tool.unavailable?.(ctx.app, ctx.worktree.id) == null,
      run: (ctx) => openTool(ctx.app, tool.id),
    })),
    {
      kind: 'action',
      id: 'home',
      title: 'Go to Home',
      keywords: ['inbox', 'dashboard', 'overview'],
      when: (ctx) => !ctx.app.ui.home,
      run: (ctx) => ctx.app.setUi('home', true),
    },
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
      id: 'switch-branch',
      title: 'Switch branch…',
      keywords: ['checkout', 'git', 'create'],
      when: (ctx) => ctx.worktree != null && isLive(ctx.worktree) && !switchBlocked(ctx.worktree, ctx.app.data.git[ctx.worktree.id]?.operation),
      run: (ctx) => {
        ctx.app.setUi('branchPickerWorktreeId', ctx.worktree!.id)
        ctx.app.showTool('changes')
      },
    },
    {
      kind: 'action',
      id: 'archive-worktree',
      title: 'Archive worktree',
      keywords: ['branch', 'remove'],
      when: (ctx) => ctx.worktree != null && isLive(ctx.worktree) && !ctx.worktree.isPrimary,
      // The palette closes first: archiving may ask about containers or uncommitted work in its own dialogs.
      run: (ctx) => void archiveWorktree(ctx.app, ctx.worktree!),
    },
    {
      kind: 'action',
      id: 'settings',
      title: 'Open settings',
      keywords: ['preferences'],
      run: (ctx) => ctx.app.setUi('settingsOpen', true),
    },
    {
      kind: 'action',
      id: 'keyboard-shortcuts',
      title: 'Keyboard shortcuts',
      keywords: ['keys', 'hotkeys'],
      run: (ctx) => ctx.app.setUi({ settingsOpen: true, settingsPage: 'shortcuts' }),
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

/** The palette commands the Editor, agents, notes, API and github plugins bring, wired to the shell. */
export function pluginCommands(app: App): Command<ShellContext>[] {
  return [
    ...editorCommands<ShellContext>({
      api: app.api,
      open: (ctx, path) => openInEditor(ctx.app, { path }),
      find: (ctx, query) => findInFiles(ctx.app, query),
      create: (ctx, kind) => createInEditor(ctx.app, kind),
      remove: (ctx) => deleteInEditor(ctx.app),
      rename: (ctx) => renameInEditor(ctx.app),
    }),
    ...agentCommands<ShellContext>({
      api: app.api,
      openContext: (ctx) => ctx.app.showTool('context'),
      notify: (message) => app.notify('info', message),
    }),
    ...notesCommands<ShellContext>({ open: (ctx) => ctx.app.showTool('context') }),
    ...apiCommands<ShellContext>({ api: app.api, open: (ctx) => ctx.app.showTool('api') }),
    ...githubCommands<ShellContext>({
      linked: (ctx) => ctx.app.data.prs[ctx.worktree!.id] != null,
      open: (ctx) => ctx.app.showTool('pr'),
      canCreate: (ctx) => ctx.app.canCreatePull(ctx.worktree!.id),
      create: (ctx) => ctx.app.setUi('createPullWorktreeId', ctx.worktree!.id),
    }),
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

/**
 * Runs the palette command `id` outside the palette, as a shortcut does: not when it's hidden, and a
 * failure toasts. A group or a search opens the palette at its frame.
 */
export async function runCommand(app: App, id: string): Promise<void> {
  const command = app.commands.commands().find((c) => c.id === id)
  const ctx = shellContext(app)
  if (!command || command.when?.(ctx) === false) return
  if (command.kind !== 'action') return void app.setUi('palette', { at: id })
  try {
    await command.run(ctx)
  } catch (error) {
    app.fail(error)
  }
}
