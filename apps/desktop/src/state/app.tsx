import { createContext, createMemo, useContext, type ParentProps } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import type { GitStatus, Project, PullRequest, Session, SessionState, Worktree } from '@gouda/protocol/domain.ts'
import { mergeStates } from '@gouda/core/agent-state.ts'
import type { ApiClient } from '../api/client.ts'
import { createUiStore } from './ui.ts'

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
    return remembered ?? list.find((w) => w.isPrimary) ?? list[0] ?? null
  })

  const sessionsFor = (worktreeId: string) =>
    data.sessions.filter((s) => s.worktreeId === worktreeId && s.closedAt == null).sort((a, b) => a.order - b.order)
  const stateOf = (worktreeId: string): SessionState => mergeStates(sessionsFor(worktreeId).map((s) => s.state))
  const projectNeedsInput = (projectId: string) =>
    data.worktrees.some((w) => w.projectId === projectId && w.archivedAt == null && stateOf(w.id) === 'needs_input')
  const attentionCount = createMemo(() =>
    data.worktrees.filter((w) => w.archivedAt == null && stateOf(w.id) === 'needs_input').length)

  return {
    api,
    sessionsFor,
    stateOf,
    projectNeedsInput,
    attentionCount,
    data,
    setData,
    ui,
    setUi,
    project,
    projectWorktrees,
    worktree,
    replace<K extends keyof AppData>(key: K, value: AppData[K]) {
      setData(key, reconcile(value, { key: 'id' }) as never)
    },
  }
}

export type App = ReturnType<typeof createApp>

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
