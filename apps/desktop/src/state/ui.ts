import { createStore } from 'solid-js/store'
import type { SourceItemKey } from '@gouda/plugin-sources/contract.ts'

export type ToolId = 'agent' | 'pr' | 'issue' | 'changes' | 'context' | 'editor' | 'database' | 'api' | 'terminal' | 'workflows' | 'dev-server' | 'logs' | 'preview'
export type SectionId = 'github' | 'issues' | 'docker' | 'workflows' | 'archive'
export type SidebarMode = 'mine' | 'reviews'
export type SettingsPageId = 'general' | 'notifications' | 'shortcuts' | 'claude' | 'context' | 'mcp' | 'github' | 'services' | 'worktrees' | 'docker'
export type ProjectSettingsPageId = 'general' | 'worktrees' | 'remotes' | 'issues' | 'diffs' | 'stacks' | 'title-bar' | 'dev-server' | 'preview' | 'database'

export type UiState = {
  /** Whether Home shows, in place of the sidebar and the worktree. Going to a project, section or worktree leaves it. */
  home: boolean
  projectId: string | null
  /** Last selected worktree per project, so switching projects returns to where you were. */
  worktreeByProject: Record<string, string>
  /** Last selected session per worktree. */
  sessionByWorktree: Record<string, string>
  /** The pull request open in the GitHub section, per project. */
  pullByProject: Record<string, number>
  /** The issue open in the Issues section, per project. */
  issueByProject: Record<string, SourceItemKey>
  /** The tool last picked, which a worktree that hasn't shown one opens on. */
  tool: ToolId
  /** The tool each worktree last showed in its main panel. */
  toolByWorktree: Record<string, ToolId>
  section: SectionId | null
  railCollapsed: boolean
  /** My Work or Reviews, per project. A project not here shows My Work. */
  modeByProject: Record<string, SidebarMode>
  settingsOpen: boolean
  /** The Settings page last open, which Settings opens at next. */
  settingsPage: SettingsPageId
  /** The open command palette, and the group frame it opened at. */
  palette: { at: string | null } | null
  /** The project whose settings dialog is open. */
  projectSettingsId: string | null
  /** The page that dialog opened at. Null opens General. */
  projectSettingsPage: ProjectSettingsPageId | null
  /** The project the new-worktree dialog is open for. */
  newWorktreeProjectId: string | null
  /** The worktree that dialog branches off, which gives it its base and name. */
  newWorktreeFrom: string | null
  /** The worktree the resume-session dialog is open for. */
  resumeWorktreeId: string | null
  /** The worktree the create-pull-request dialog is open for. */
  createPullWorktreeId: string | null
  /** The stack's home worktree the Delegate dialog is open for. */
  delegateWorktreeId: string | null
  /** The worktree whose branch picker was asked for, until the Changes tool opens it. */
  branchPickerWorktreeId: string | null
  /** The plan usage window the usage meter shows. Null means the 5-hour one. */
  usageWindow: string | null
  /** Whether the terminal panel shows under the tool. */
  terminalOpen: boolean
  /** The terminal panel's height in pixels, once dragged. */
  terminalHeight: number | null
  /** Whether diffs show test files. */
  showTests: boolean
  /** The member of its stack each worktree's PR tool shows in place of its own pull request. */
  stackPullByWorktree: Record<string, number | undefined>
  /** The stacks whose members the sidebar lists. */
  openStacks: string[]
}

const KEY = 'gouda.ui'

const PLACES: ReadonlyArray<keyof UiState> = ['projectId', 'section', 'worktreeByProject']

/** Whether a change to the UI goes somewhere, which leaves Home unless it says to stay. */
const navigates = (first: unknown): boolean =>
  typeof first === 'string'
    ? PLACES.includes(first as keyof UiState)
    : first != null && typeof first === 'object' && !('home' in first) && PLACES.some((key) => key in first)

const DEFAULTS: UiState = {
  home: false,
  projectId: null,
  worktreeByProject: {},
  sessionByWorktree: {},
  pullByProject: {},
  issueByProject: {},
  tool: 'agent',
  toolByWorktree: {},
  section: null,
  railCollapsed: false,
  modeByProject: {},
  settingsOpen: false,
  settingsPage: 'general',
  palette: null,
  projectSettingsId: null,
  projectSettingsPage: null,
  newWorktreeProjectId: null,
  newWorktreeFrom: null,
  resumeWorktreeId: null,
  createPullWorktreeId: null,
  delegateWorktreeId: null,
  branchPickerWorktreeId: null,
  usageWindow: null,
  terminalOpen: false,
  terminalHeight: null,
  showTests: true,
  stackPullByWorktree: {},
  openStacks: [],
}

function load(): UiState {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<UiState>
    // The terminal was a tool before it was a panel, and notes were a tool before they were part of Context.
    const terminal = saved.tool === 'terminal'
    const notes = (saved.tool as string) === 'notes'
    const modes = Object.fromEntries(Object.entries(saved.modeByProject ?? {}).filter(([, mode]) => mode === 'reviews' || mode === 'mine'))
    return { ...structuredClone(DEFAULTS), ...saved, ...(terminal ? { tool: 'agent', terminalOpen: true } : {}), ...(notes ? { tool: 'context' } : {}), modeByProject: modes, settingsOpen: false, palette: null, projectSettingsId: null, projectSettingsPage: null, newWorktreeProjectId: null, newWorktreeFrom: null, resumeWorktreeId: null, createPullWorktreeId: null, delegateWorktreeId: null, branchPickerWorktreeId: null }
  } catch {
    return structuredClone(DEFAULTS)
  }
}

export function createUiStore() {
  const [ui, setUi] = createStore<UiState>(load())
  const persist = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(ui))
    } catch {
      // Storage can be unavailable; selection just won't survive a reload.
    }
  }
  const update: typeof setUi = ((...args: unknown[]) => {
    ;(setUi as (...a: unknown[]) => void)(...args)
    if (ui.home && navigates(args[0])) setUi('home', false)
    persist()
  }) as typeof setUi
  return [ui, update] as const
}
