import { createContext, createEffect, createMemo, createSignal, on, onCleanup, useContext, type ParentProps } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import { isProjectFolder, type GitStatus, type Project, type PullRequest, type Session, type SessionState, type Settings, type Worktree } from '@gouda/protocol/domain.ts'
import { mergeStates } from '@gouda/core/agent-state.ts'
import type { PlanLimits } from '@gouda/plugin-agents/contract/limits.ts'
import { createDrafts } from '@gouda/plugin-agents/client/drafts.ts'
import { createPeeks } from '@gouda/plugin-agents/client/peek.ts'
import type { DatabaseAvailability } from '@gouda/plugin-database/contract.ts'
import type { DockerWorktreeSummary } from '@gouda/plugin-docker/contract.ts'
import type { ProjectSourcesChanged, SourceLink, SourceLinksChanged } from '@gouda/plugin-sources/contract.ts'
import type { DevServerConfigured } from '@gouda/plugin-terminal/contract.ts'
import type { WorkflowNotice, WorkflowRunChanged } from '@gouda/plugin-workflows/contract.ts'
import type { GitHubAccount, PrStack, ProjectStacks, StackSynced } from '@gouda/plugin-github/contract.ts'
import { createWorkflowEditors } from '@gouda/plugin-workflows/client/editor/model.ts'
import type { Toast, ToastAction } from '@gouda/ui/kit.tsx'
import { createCommandRegistry, type CommandContext, type CommandRegistry } from '@gouda/ui/palette/commands.ts'
import type { ApiClient } from '../api/client.ts'
import { playNeedsInputChime } from './chime.ts'
import { createEditorRequests } from './editor.ts'
import { createPullReadiness } from './pulls.ts'
import { createUiStore, type ToolId } from './ui.ts'

export type AppData = {
  projects: Project[]
  worktrees: Worktree[]
  sessions: Session[]
  git: Record<string, GitStatus>
  prs: Record<string, PullRequest>
}

function createApp(api: ApiClient) {
  const [data, setData] = createStore<AppData>({ projects: [], worktrees: [], sessions: [], git: {}, prs: {} })
  const [ui, setUi] = createUiStore()
  const drafts = createDrafts()
  const peeks = createPeeks()

  const project = createMemo(() => data.projects.find((p) => p.id === ui.projectId) ?? data.projects[0] ?? null)
  const projectWorktrees = createMemo(() => {
    const id = project()?.id
    return id ? data.worktrees.filter((w) => w.projectId === id) : []
  })
  const worktree = createMemo(() => {
    const p = project()
    if (!p) return null
    const list = projectWorktrees()
    const remembered = list.find((w) => w.id === ui.worktreeByProject[p.id])
    return remembered ?? list.find(isProjectFolder) ?? list[0] ?? null
  })
  /** The tool the selected worktree last showed, else the one last picked. */
  const tool = (): ToolId => {
    const id = worktree()?.id
    return (id ? ui.toolByWorktree[id] : undefined) ?? ui.tool
  }
  /** Shows `next` in the main panel, and remembers it as the selected worktree's tool. */
  const showTool = (next: ToolId) => {
    const id = worktree()?.id
    setUi({ tool: next, section: null })
    if (id) setUi('toolByWorktree', id, next)
  }
  // The File peek follows the worktree: it stays across session switches and closes when you leave.
  createEffect(on(() => worktree()?.id, (id, left) => {
    if (left && left !== id) peeks.close(left)
  }))

  const sessionsFor = (worktreeId: string) =>
    data.sessions.filter((s) => s.worktreeId === worktreeId && s.closedAt == null).sort((a, b) => a.order - b.order)
  const stateOf = (worktreeId: string): SessionState => mergeStates(sessionsFor(worktreeId).map((s) => s.state))
  const session = createMemo(() => {
    const w = worktree()
    if (!w) return null
    const list = sessionsFor(w.id)
    return list.find((s) => s.id === ui.sessionByWorktree[w.id]) ?? list.at(-1) ?? null
  })
  const projectNeedsInput = (projectId: string) =>
    data.worktrees.some((w) => w.projectId === projectId && w.archivedAt == null && stateOf(w.id) === 'needs_input')
  const projectRunning = (projectId: string) =>
    data.worktrees.some((w) => w.projectId === projectId && w.archivedAt == null && sessionsFor(w.id).some((s) => s.state === 'running'))
  const attentionCount = createMemo(() =>
    data.worktrees.filter((w) => w.archivedAt == null && stateOf(w.id) === 'needs_input').length)

  const replace = <K extends keyof AppData>(key: K, value: AppData[K]) => {
    setData(key, reconcile(value, { key: 'id' }) as never)
  }

  const [toasts, setToasts] = createSignal<Toast[]>([])
  let toastId = 0
  const dismiss = (id: number) => setToasts((list) => list.filter((t) => t.id !== id))
  /** A toast with an action stays until it's dismissed or acted on. */
  const toast = (kind: Toast['kind'], message: string, action?: ToastAction) => {
    const id = ++toastId
    setToasts((list) => [...list, { id, kind, message, ...(action ? { action } : {}) }])
    if (!action) setTimeout(() => dismiss(id), kind === 'error' ? 8000 : 4000)
    return id
  }
  const notify = (kind: Toast['kind'], message: string, action?: ToastAction): void => void toast(kind, message, action)
  const fail = (error: unknown) => notify('error', error instanceof Error ? error.message : String(error))

  const loadProjects = async () => replace('projects', await api.get<Project[]>('/v1/projects'))
  const loadWorktrees = async () => replace('worktrees', await api.get<Worktree[]>('/v1/worktrees'))
  const loadSessions = async () => replace('sessions', await api.get<Session[]>('/v1/sessions'))
  const loadGit = async () => setData('git', reconcile(await api.get<Record<string, GitStatus>>('/v1/git/status')))
  const loadPrs = async () => setData('prs', reconcile(await api.get<Record<string, PullRequest>>('/v1/github/prs')))
  const refresh = () => Promise.all([loadProjects(), loadWorktrees(), loadGit(), loadSessions(), loadPrs()]).catch(fail)
  void refresh()
  const [settings, setSettings] = createSignal<Settings | null>(null)
  api.get<Settings>('/v1/settings').then(setSettings, fail)
  const [limits, setLimits] = createSignal<PlanLimits>({ available: true, limits: [] })
  api.get<PlanLimits>('/v1/usage/limits').then(setLimits, fail)
  const [dockerSummaries, setDockerSummaries] = createSignal<DockerWorktreeSummary[]>([])
  api.get<DockerWorktreeSummary[]>('/v1/docker/summaries').then(setDockerSummaries, () => {})
  const docker = (worktreeId: string | undefined) => (worktreeId ? dockerSummaries().find((s) => s.worktreeId === worktreeId) : undefined)
  const [databases, setDatabases] = createSignal<DatabaseAvailability>({})
  api.get<DatabaseAvailability>('/v1/database/available').then(setDatabases, () => {})
  const database = (worktreeId: string | undefined) => (worktreeId ? databases()[worktreeId] === true : false)
  const [devServerProjects, setDevServerProjects] = createSignal<DevServerConfigured>([])
  api.get<DevServerConfigured>('/v1/dev-server/configured').then(setDevServerProjects, () => {})
  /** Whether the project has a dev server command, which is when its worktrees' Dev server tool shows. */
  const devServer = (projectId: string | undefined) => (projectId ? devServerProjects().includes(projectId) : false)
  const [sourceLinks, setSourceLinks] = createSignal<SourceLink[]>([])
  api.get<SourceLink[]>('/v1/sources/links').then(setSourceLinks, () => {})
  /** The issues the worktree is linked to. */
  const issueLinks = (worktreeId: string | undefined) => (worktreeId ? sourceLinks().filter((link) => link.worktreeId === worktreeId) : [])
  const [issueProjects, setIssueProjects] = createSignal<ReadonlySet<string>>(new Set())
  api.get<string[]>('/v1/sources/projects').then((ids) => setIssueProjects(new Set(ids)), () => {})
  /** Whether the project shows issues from any source. Its worktrees' Issue tool shows then, or while one is linked to an issue. */
  const showsIssues = (projectId: string | undefined) => (projectId ? issueProjects().has(projectId) : false)
  const [stackLists, setStackLists] = createSignal<ProjectStacks>({})
  api.get<ProjectStacks>('/v1/github/stacks').then(setStackLists, () => {})
  /** The project's stacks, as `gh stack` keeps them. */
  const stacks = (projectId: string | undefined): PrStack[] => (projectId ? stackLists()[projectId] ?? [] : [])
  const [runWorktrees, setRunWorktrees] = createSignal<ReadonlySet<string>>(new Set())
  const noteWorkflowRun = (worktreeId: string) => {
    if (!runWorktrees().has(worktreeId)) setRunWorktrees(new Set([...runWorktrees(), worktreeId]))
  }
  api.get<string[]>('/v1/workflow-runs/worktrees').then((ids) => setRunWorktrees(new Set([...runWorktrees(), ...ids])), () => {})
  /** Whether the worktree has workflow runs, which is when its Workflows tool shows. */
  const workflowRuns = (worktreeId: string | undefined) => (worktreeId ? runWorktrees().has(worktreeId) : false)
  const workflowEditors = createWorkflowEditors(api)
  let signedOutToast: number | null = null
  const githubAccount = (account: GitHubAccount) => {
    const showing = signedOutToast != null && toasts().some((t) => t.id === signedOutToast)
    if (account.connected || account.signedOutAt == null) {
      if (showing) dismiss(signedOutToast!)
      return
    }
    if (showing) return
    signedOutToast = toast('error', "GitHub turned down Gouda's sign-in, so Gouda signed out. Pull requests won't refresh until you reconnect.", {
      label: 'Reconnect',
      run: () => setUi({ settingsOpen: true, settingsPage: 'github' }),
    })
  }
  api.get<GitHubAccount>('/v1/github/account').then(githubAccount, () => {})
  const unsubscribers = [
    api.on('projects:changed', () => void loadProjects().catch(fail)),
    api.on('worktrees:changed', () => void loadWorktrees().catch(fail)),
    api.on('agents:session', (session: Session) => {
      const at = data.sessions.findIndex((s) => s.id === session.id)
      const before = at >= 0 ? data.sessions[at]!.state : null
      // A workflow's session that stops to ask is announced by the run's own notice, which chimes for it.
      const asks = before && before !== 'needs_input' && session.state === 'needs_input' && session.origin?.kind !== 'workflow'
      if (asks && settings()?.needsInputSound !== false) playNeedsInputChime()
      if (at >= 0) setData('sessions', at, reconcile(session))
      else setData('sessions', data.sessions.length, session)
    }),
    api.on('settings:changed', (next: Settings) => setSettings(next)),
    api.on('agents:limits', (next: PlanLimits) => setLimits(next)),
    api.on('docker:summaries', (next: DockerWorktreeSummary[]) => setDockerSummaries(next)),
    api.on('database:available', (next: DatabaseAvailability) => setDatabases(next)),
    api.on('dev-server:configured', (next: DevServerConfigured) => setDevServerProjects(next)),
    api.on('sources:projects', (changed: ProjectSourcesChanged) => {
      const next = new Set(issueProjects())
      if (changed.sources.length) next.add(changed.projectId)
      else next.delete(changed.projectId)
      setIssueProjects(next)
    }),
    api.on('sources:links', (changed: SourceLinksChanged) => setSourceLinks([...sourceLinks().filter((link) => link.worktreeId !== changed.worktreeId), ...changed.links])),
    api.on('github:stacks', (next: ProjectStacks) => setStackLists(next)),
    api.on('github:account', githubAccount),
    api.on('github:stack-synced', (synced: StackSynced) => notify(synced.ok ? 'info' : 'error', synced.message)),
    api.on('workflows:run-changed', (payload: WorkflowRunChanged) => noteWorkflowRun(payload.worktreeId)),
    api.on('workflows:notice', (notice: WorkflowNotice) => {
      const message = notice.kind === 'notify' ? [notice.title, notice.message].filter(Boolean).join(': ') : notice.message
      notify(notice.kind === 'run-failed' || notice.kind === 'trigger-skipped' ? 'error' : 'info', message)
      if (notice.kind === 'gate' && settings()?.needsInputSound !== false) playNeedsInputChime()
    }),
    api.on('agents:sessions-changed', () => void loadSessions().catch(fail)),
    api.on('git:status', (payload: { worktreeId: string; status: GitStatus }) => setData('git', payload.worktreeId, payload.status)),
    api.on('github:prs', (prs: Record<string, PullRequest>) => setData('prs', reconcile(prs))),
  ]
  let lastFocusSync = 0
  const onFocus = () => {
    if (Date.now() - lastFocusSync < 30_000) return
    lastFocusSync = Date.now()
    api.post('/v1/github/sync').catch(() => {})
  }
  window.addEventListener('focus', onFocus)
  unsubscribers.push(() => window.removeEventListener('focus', onFocus))
  onCleanup(() => unsubscribers.forEach((off) => off()))
  const editorRequests = createEditorRequests()
  const canCreatePull = createPullReadiness(api, { worktree, project, data })
  const commands: CommandRegistry<ShellContext> = createCommandRegistry<ShellContext>()

  return {
    api,
    toasts,
    dismiss,
    notify,
    fail,
    refresh,
    settings,
    limits,
    docker,
    database,
    devServer,
    issueLinks,
    showsIssues,
    sourceLinks,
    stacks,
    workflowRuns,
    noteWorkflowRun,
    workflowEditors,
    editorRequests,
    canCreatePull,
    commands,
    sessionsFor,
    session,
    drafts,
    peeks,
    stateOf,
    projectNeedsInput,
    projectRunning,
    attentionCount,
    data,
    setData,
    ui,
    setUi,
    project,
    projectWorktrees,
    worktree,
    tool,
    showTool,
    replace,
  }
}

export type App = ReturnType<typeof createApp>

/** What a palette command runs against: the selection when the palette opened, and the app it acts on. */
export type ShellContext = CommandContext & { app: App }

const AppContext = createContext<App>()

export function AppProvider(props: ParentProps<{ api: ApiClient }>) {
  const app = createApp(props.api)
  return <AppContext.Provider value={app}>{props.children}</AppContext.Provider>
}

export function useApp(): App {
  const app = useContext(AppContext)
  if (!app) throw new Error('useApp() called outside AppProvider')
  return app
}
