import { createEffect, createMemo, createSignal, on, onCleanup, untrack } from 'solid-js'
import { startedByPerson, type Project, type Session, type SessionState, type Worktree } from '@gouda/protocol/domain.ts'
import { branchedName, branchFromName } from '@gouda/core/command/branch-name.ts'
import type { SessionGlance } from '@gouda/plugin-agents/contract/glance.ts'
import type { ListedPull, PullListPage, PullsChanged } from '@gouda/plugin-github/contract.ts'
import type { ProjectSource, SourceConnection, SourceItem, SourceItemList, SourceSeed } from '@gouda/plugin-sources/contract.ts'
import type { DevServerStatus } from '@gouda/plugin-terminal/contract.ts'
import type { PauseAllWorkflowTriggers, WorkflowRun, WorkflowsSummary } from '@gouda/plugin-workflows/contract.ts'
import { ApiError } from '../api/client.ts'
import type { App } from './app.tsx'
import { goToWorktree } from './notifications.ts'
import { startWhenReady } from './sessions.ts'
import { throttle } from './tray.ts'
import type { ToolId } from './ui.ts'
import { openNewWorktree } from './worktrees.ts'

/** How often what Home reads from GitHub and the sources is read again while it shows. Review requests need GitHub's search, which is rate-limited apart. */
const PULLS_MS = 2 * 60_000
const REVIEWS_MS = 3 * 60_000
const ISSUES_MS = 5 * 60_000
/** How long a worktree with changes waits untouched before Housekeeping calls it idle. */
export const IDLE_AFTER_MS = 24 * 3_600_000

export type InboxKind = 'input' | 'failed' | 'checks' | 'conflict' | 'changes' | 'review' | 'finished'
export type InboxFilter = 'all' | 'input' | 'blocked' | 'reviews' | 'finished'
export const FILTER_OF: Record<InboxKind, Exclude<InboxFilter, 'all'>> = {
  input: 'input',
  failed: 'blocked',
  checks: 'blocked',
  conflict: 'blocked',
  changes: 'blocked',
  review: 'reviews',
  finished: 'finished',
}
const KIND_ORDER: InboxKind[] = ['input', 'failed', 'checks', 'conflict', 'changes', 'review', 'finished']

/** Something across every project that waits on you: a session's question, failure or finished turn, or a pull request's. */
export type InboxItem = {
  key: string
  kind: InboxKind
  project: Project
  /** Null for one of your pull requests that no worktree has. */
  worktree: Worktree | null
  session?: Session
  glance?: SessionGlance
  pull?: ListedPull
  /** When it began waiting on you. */
  at: number
}

/** What a pull request of yours waits on you for: a conflict with its base, failing checks, or changes asked for. */
export function pullKind(pull: ListedPull): InboxKind | null {
  if (pull.draft) return null
  if (pull.mergeStateStatus === 'DIRTY') return 'conflict'
  if (pull.checks === 'FAILURE' || pull.checks === 'ERROR') return 'checks'
  return pull.reviewDecision === 'CHANGES_REQUESTED' ? 'changes' : null
}

/** A session of a person's waiting on them, from its state and what its transcript ends with. */
function sessionKind(session: Session): InboxKind | null {
  if (session.state === 'needs_input') return 'input'
  if (!session.unread) return null
  return session.state === 'error' ? 'failed' : session.state === 'idle' ? 'finished' : null
}

/** A worktree's name for a task, from its prompt's first words, stepping past a name or branch the project has. */
export function taskName(prompt: string, taken: Iterable<string>): string {
  const base = branchFromName(prompt.replace(/\//g, ' ').trim().split(/\s+/).slice(0, 4).join(' ')) || 'task'
  const names = new Set(taken)
  return names.has(base) ? branchedName(base, names) : base
}

export type WorktreeState = 'running' | 'input' | 'idle'
export type AssignedItem = { project: Project; item: SourceItem }
export type ReviewRequest = { project: Project; pull: ListedPull }

/**
 * What Home shows, read while it's showing: a glance at each open session, your pull requests and the ones asking
 * your review in each project, the items sources assign you, workflow runs and schedules, and live dev servers.
 * Leaving Home stops reading; coming back reads it all again.
 */
export function createHome(app: App) {
  const api = app.api
  const [now, setNow] = createSignal(Date.now())
  const [glances, setGlances] = createSignal<ReadonlyMap<string, SessionGlance>>(new Map())
  const [mine, setMine] = createSignal<Record<string, ListedPull[]>>({})
  const [reviews, setReviews] = createSignal<Record<string, ListedPull[]>>({})
  const [issues, setIssues] = createSignal<AssignedItem[]>([])
  const [runs, setRuns] = createSignal<WorkflowRun[]>([])
  const [summary, setSummary] = createSignal<WorkflowsSummary | null>(null)
  const [devServers, setDevServers] = createSignal<DevServerStatus[]>([])

  const githubProjects = () => app.data.projects.filter((project) => project.githubRepo)
  const pullsOf = (project: Project, filter: 'mine' | 'review') =>
    api.get<PullListPage>(`/v1/projects/${project.id}/pulls?state=open&filter=${filter}`).then((page) => page.pulls, () => null)
  const loadMine = (projects = githubProjects()) =>
    projects.forEach((project) => void pullsOf(project, 'mine').then((pulls) => pulls && setMine((all) => ({ ...all, [project.id]: pulls }))))
  const loadReviews = () =>
    githubProjects().forEach((project) => void pullsOf(project, 'review').then((pulls) => pulls && setReviews((all) => ({ ...all, [project.id]: pulls }))))

  const loadIssues = async () => {
    const connections = await api.get<SourceConnection[]>('/v1/sources/connections').catch((): SourceConnection[] => [])
    const providerOf = new Map(connections.map((connection) => [connection.id, connection.provider]))
    const found = await Promise.all(app.data.projects.map(async (project) => {
      const mapped = await api.get<ProjectSource[]>(`/v1/projects/${project.id}/sources`).catch((): ProjectSource[] => [])
      const providers = [...new Set(mapped.flatMap((source) => providerOf.get(source.connectionId) ?? []))]
      const lists = await Promise.all(providers.map((provider) =>
        api.get<SourceItemList>(`/v1/projects/${project.id}/sources/${encodeURIComponent(provider)}/mine`).then((list) => list.items, (): SourceItem[] => [])))
      return lists.flat().map((item) => ({ project, item }))
    }))
    setIssues(found.flat())
  }

  const loadGlances = throttle(() => void api.get<SessionGlance[]>('/v1/sessions/glance').then((list) => setGlances(new Map(list.map((glance) => [glance.sessionId, glance]))), () => {}), 1000)
  const loadWorkflows = throttle(() => {
    api.get<WorkflowRun[]>('/v1/workflow-runs?limit=30').then(setRuns, () => {})
    api.get<WorkflowsSummary>('/v1/workflows/summary').then(setSummary, () => {})
  }, 1000)

  createEffect(() => {
    if (!app.ui.home) return
    untrack(() => {
      setNow(Date.now())
      loadGlances()
      loadWorkflows()
      api.get<DevServerStatus[]>('/v1/dev-servers').then(setDevServers, () => {})
    })
    const timers = [
      setInterval(() => setNow(Date.now()), 1000),
      setInterval(() => loadMine(), PULLS_MS),
      setInterval(loadReviews, REVIEWS_MS),
      setInterval(() => void loadIssues(), ISSUES_MS),
    ]
    const offs = [
      api.on('agents:event', loadGlances),
      api.on('agents:session', loadGlances),
      api.on('agents:sessions-changed', loadGlances),
      api.on('workflows:run-changed', loadWorkflows),
      api.on('workflows:triggers-changed', loadWorkflows),
      api.on('github:pulls', ({ repo }: PullsChanged) => loadMine(githubProjects().filter((project) => project.githubRepo!.toLowerCase() === repo))),
      api.on('dev-server:changed', (status: DevServerStatus) =>
        setDevServers((list) => [...list.filter((each) => each.worktreeId !== status.worktreeId), ...(status.state === 'stopped' ? [] : [status])])),
    ]
    onCleanup(() => {
      timers.forEach(clearInterval)
      offs.forEach((off) => off())
      loadGlances.cancel()
      loadWorkflows.cancel()
    })
  })

  // What's read per project is read again once the projects are known, and when one is added or its repo changes.
  const projectsKey = createMemo(() => app.data.projects.map((p) => `${p.id}:${p.githubRepo ?? ''}`).join())
  createEffect(on([() => app.ui.home, projectsKey], ([showing]) => {
    if (!showing) return
    loadMine()
    loadReviews()
    void loadIssues()
  }))

  const live = createMemo(() => new Map(app.data.worktrees.filter((w) => w.archivedAt == null && !w.provisioning).map((w) => [w.id, w])))
  const projectOf = (projectId: string) => app.data.projects.find((p) => p.id === projectId)
  const peopleSessions = () => app.data.sessions.filter((s) => s.closedAt == null && startedByPerson(s) && live().has(s.worktreeId))

  const inbox = createMemo<InboxItem[]>(() => {
    const items: InboxItem[] = []
    for (const session of peopleSessions()) {
      const kind = sessionKind(session)
      const worktree = live().get(session.worktreeId)!
      const project = projectOf(worktree.projectId)
      if (!kind || !project) continue
      const glance = glances().get(session.id)
      const at = kind === 'input' ? glance?.request?.at : glance?.endedAt
      items.push({ key: `session:${session.id}`, kind, project, worktree, session, glance, at: at ?? glance?.activeAt ?? session.createdAt })
    }
    const pullItems = (lists: Record<string, ListedPull[]>, kindOf: (pull: ListedPull) => InboxKind | null) => {
      for (const [projectId, pulls] of Object.entries(lists)) {
        const project = projectOf(projectId)
        if (!project) continue
        for (const pull of pulls) {
          const kind = kindOf(pull)
          const worktree = pull.worktreeId ? live().get(pull.worktreeId) ?? null : null
          if (kind) items.push({ key: `pull:${projectId}:${pull.number}`, kind, project, worktree, pull, at: pull.updatedAt })
        }
      }
    }
    pullItems(mine(), pullKind)
    pullItems(reviews(), (pull) => (pull.worktreeId && live().has(pull.worktreeId) ? 'review' : null))
    return items.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || b.at - a.at)
  })

  const turnAt = (session: Session) => glances().get(session.id)?.turnAt ?? session.createdAt
  const running = createMemo(() => peopleSessions().filter((s) => s.state === 'running').sort((a, b) => turnAt(a) - turnAt(b)))

  const assigned = createMemo(() => {
    const held = new Set(app.sourceLinks().filter((link) => live().has(link.worktreeId)).map((link) => `${link.provider}:${link.connectionId}:${link.identifier}`))
    return issues().filter(({ item }) => !held.has(`${item.provider}:${item.connectionId}:${item.identifier}`))
  })

  const reviewRequests = createMemo<ReviewRequest[]>(() =>
    Object.entries(reviews()).flatMap(([projectId, pulls]) => {
      const project = projectOf(projectId)
      return project ? pulls.filter((pull) => !pull.worktreeId || !live().has(pull.worktreeId)).map((pull) => ({ project, pull })) : []
    }).sort((a, b) => b.pull.updatedAt - a.pull.updatedAt))

  /** When anything last happened in the worktree, or when it was made. */
  const activeAt = (worktree: Worktree) =>
    Math.max(worktree.createdAt, ...app.sessionsFor(worktree.id).map((s) => glances().get(s.id)?.activeAt ?? s.createdAt))
  const worktreeState = (worktreeId: string): WorktreeState => {
    const state: SessionState = app.stateOf(worktreeId)
    return state === 'running' ? 'running' : state === 'needs_input' ? 'input' : 'idle'
  }
  /** Every live worktree, the one last worked in first. */
  const worktrees = createMemo(() => [...live().values()].filter((w) => projectOf(w.projectId)).sort((a, b) => activeAt(b) - activeAt(a)))

  const upcoming = () => summary()?.upcoming ?? []
  const paused = () => summary()?.paused ?? 'none'
  const togglePause = () => {
    const body: PauseAllWorkflowTriggers = { paused: paused() !== 'all' }
    api.post<WorkflowsSummary>('/v1/workflow-triggers/pause', body).then(setSummary, app.fail)
  }

  return {
    now,
    glances,
    inbox,
    running,
    turnAt,
    assigned,
    reviewRequests,
    worktrees,
    activeAt,
    worktreeState,
    runs,
    upcoming,
    paused,
    togglePause,
    devServers,
    needInput: () => peopleSessions().filter((s) => s.state === 'needs_input').length,
    /** Drops a review request once it's checked out, rather than once its list is read again. */
    reviewed: (projectId: string, number: number) => setReviews((all) => ({ ...all, [projectId]: (all[projectId] ?? []).filter((pull) => pull.number !== number) })),
    /** Drops an item once a worktree is started for it. */
    started: (item: SourceItem) => setIssues((all) => all.filter((each) => each.item !== item)),
  }
}

export type HomeModel = ReturnType<typeof createHome>

/** Takes Gouda out of Home to the worktree, showing `tool`, even before the worktree's in the list. */
export function openOn(app: App, worktree: Pick<Worktree, 'id' | 'projectId'>, tool: ToolId): void {
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.setUi('toolByWorktree', worktree.id, tool)
  app.setUi({ projectId: worktree.projectId, section: null, tool })
}

/** Starts a worktree in the project named for the task, and Claude on it there. Throws, so the caller can say why it failed. */
export async function launch(app: App, project: Project, prompt: string): Promise<void> {
  const taken = app.data.worktrees.filter((w) => w.projectId === project.id).flatMap((w) => [w.name, w.branch])
  const name = taskName(prompt, taken)
  const worktree = await app.api.post<Worktree>(`/v1/projects/${project.id}/worktrees`, { kind: 'new', name, branch: branchFromName(name) })
  app.setUi('projectId', project.id)
  openNewWorktree(app, worktree)
  startWhenReady(app, worktree.id, prompt)
}

/** Starts a worktree for an item assigned to you, named, branched and prompted as its source seeds it, or goes to the one it has. */
export async function startItem(app: App, project: Project, item: SourceItem): Promise<boolean> {
  const path = `/v1/projects/${project.id}/sources/${encodeURIComponent(item.provider)}/items/${encodeURIComponent(item.identifier)}`
  const connection = `connection=${encodeURIComponent(item.connectionId)}`
  try {
    const seed = await app.api.get<SourceSeed>(`${path}/seed?${connection}`)
    const worktree = await app.api.post<Worktree>(`${path}/worktree?${connection}`, { name: seed.name, branch: seed.branch })
    app.setUi('projectId', project.id)
    openNewWorktree(app, worktree)
    startWhenReady(app, worktree.id, seed.prompt)
    return true
  } catch (error) {
    const held = error instanceof ApiError && error.code === 'item_has_worktree' ? error.details.worktreeId : null
    if (typeof held === 'string') goToWorktree(app, held)
    else app.fail(error)
    return false
  }
}

/** Checks a pull request asking your review out into a worktree, and shows it there. */
export async function reviewPull(app: App, project: Project, number: number): Promise<boolean> {
  try {
    openOn(app, await app.api.post<Worktree>(`/v1/projects/${project.id}/pulls/${number}/checkout`), 'pr')
    return true
  } catch (error) {
    app.fail(error)
    return false
  }
}
