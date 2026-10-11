import { createEffect, createMemo, createResource, createSignal, onCleanup } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import type { MergeMethod, MergeSettings, PendingComment, PrSynced, PullBranch, PullConflicts, PullDetail, PullFiles } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'
import { actionFailure, reviewDecision, type ActionFailure } from './model.ts'

export type PullScope = { api: GitHubApi; repo: string; number: number }

const ALL_METHODS: MergeMethod[] = ['merge', 'squash', 'rebase']
/** How often a pull whose mergeability GitHub is still working out is read again. */
const UNKNOWN_REPOLL_MS = 3_000

/** One pull request as the tool reads it: the detail, re-read on `pr-synced` and window focus, and every action's outcome. */
export function createPull(scope: PullScope) {
  const { api, repo, number } = scope
  const repoKey = repo.toLowerCase()
  const path = (suffix = '') => `/v1/github/repos/${repo}/pulls/${number}${suffix}`
  const [held, setHeld] = createStore<{ detail: PullDetail | null }>({ detail: null })
  const detail = () => held.detail
  const [loadFailure, setLoadFailure] = createSignal<ActionFailure | null>(null)
  const [actionFailed, setActionFailed] = createSignal<ActionFailure | null>(null)
  const [busy, setBusy] = createSignal<string | null>(null)

  const load = async (force = false) => {
    try {
      setHeld('detail', reconcile(await api.get<PullDetail>(path(force ? '?force=1' : ''))))
      setLoadFailure(null)
    } catch (error) {
      if (!detail()) setLoadFailure(actionFailure(error))
    }
  }
  const [files, setFiles] = createStore<{ loaded: PullFiles | null }>({ loaded: null })
  const [filesFailed, setFilesFailed] = createSignal(false)
  const loadFiles = async () => {
    try {
      setFiles('loaded', reconcile(await api.get<PullFiles>(path('/files')), { key: 'path' }))
      setFilesFailed(false)
    } catch {
      setFilesFailed(true)
    }
  }
  const [pending, setPending] = createStore<{ list: PendingComment[] }>({ list: [] })
  const loadPending = async () => {
    try {
      setPending('list', reconcile(await api.get<PendingComment[]>(path('/pending-comments')), { key: 'id' }))
    } catch {
      // The last list read stays until the next one answers.
    }
  }
  const reload = () => Promise.all([load(), loadFiles(), loadPending()])
  void reload()

  const listeners: Array<() => void> = []
  const on = (channel: string, handler: (payload: PrSynced) => void) => listeners.push(api.on(channel, handler))
  const mine = (payload: { repo?: string; number?: number }) => payload?.repo?.toLowerCase() === repoKey && payload.number === number
  on('github:pr-synced', (payload) => mine(payload) && void reload())
  const onFocus = () => void reload()
  window.addEventListener('focus', onFocus)
  onCleanup(() => {
    listeners.forEach((off) => off())
    window.removeEventListener('focus', onFocus)
  })

  const conflicting = () => detail()?.pull?.mergeable === 'CONFLICTING'
  const [conflicts] = createResource(
    () => (conflicting() ? { base: detail()?.pull?.baseRef ?? '' } : false),
    ({ base }) => api.get<PullConflicts>(path(`/conflicts?base=${encodeURIComponent(base)}`)).catch((): PullConflicts => ({ available: false, files: [] })),
  )
  const [fileRequest, setFileRequest] = createSignal<{ path: string; line?: { side: 'LEFT' | 'RIGHT'; number: number }; at: number } | null>(null)
  const [mergeSettings] = createResource(() => api.get<MergeSettings>(`/v1/github/repos/${repo}/merge-settings`).catch(() => null))
  const mergeMethods = () => mergeSettings()?.methods ?? ALL_METHODS
  const [chosenMethod, setMergeMethod] = createSignal<MergeMethod | null>(null)
  const mergeMethod = (): MergeMethod => {
    const chosen = chosenMethod()
    return chosen && mergeMethods().includes(chosen) ? chosen : mergeSettings()?.defaultMethod ?? 'merge'
  }

  const open = () => detail()?.pull?.state === 'open'
  const unknown = () => open() && (detail()?.pull?.mergeStateStatus === 'UNKNOWN' || detail()?.pull?.mergeable === 'UNKNOWN')
  createEffect(() => {
    if (!unknown()) return
    const timer = setInterval(() => void load(true), UNKNOWN_REPOLL_MS)
    onCleanup(() => clearInterval(timer))
  })

  const [branch, { refetch: reloadBranch }] = createResource(
    () => detail()?.pull?.state === 'merged',
    () => api.get<PullBranch>(path('/branch')).catch(() => null),
  )

  /** Runs an action, re-reads the pull after it, and keeps its failure for the overview to show. */
  const run = async (name: string, work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(name)
    setActionFailed(null)
    try {
      await work()
      await reload()
      return true
    } catch (error) {
      setActionFailed(actionFailure(error))
      return false
    } finally {
      setBusy(null)
    }
  }

  return {
    repo,
    number,
    path,
    detail,
    pull: () => detail()?.pull ?? null,
    loadFailure,
    load,
    files: () => files.loaded?.files ?? [],
    filesCompleteness: () => files.loaded?.completeness ?? null,
    filesLoading: () => files.loaded == null && !filesFailed(),
    /** Ticks a file viewed or not at once, then tells the service. */
    setViewed: (file: string, viewed: boolean) => {
      const at = files.loaded?.files.findIndex((f) => f.path === file) ?? -1
      if (at >= 0) setFiles('loaded', 'files', at, 'viewed', viewed)
      api.post(path('/viewed'), { path: file, viewed }).catch((error) => {
        setActionFailed(actionFailure(error))
        void loadFiles()
      })
    },
    /** The line comments held for the next review, oldest first. */
    pending: () => pending.list,
    loadPending,
    /** Drops a pending comment at once, then tells the service. */
    discardPending: (id: number) => {
      setPending('list', (list) => list.filter((c) => c.id !== id))
      api.del(path(`/pending-comments/${id}`)).catch((error) => {
        setActionFailed(actionFailure(error))
        void loadPending()
      })
    },
    reviewDecision: createMemo(() => reviewDecision(detail()?.reviews ?? [])),
    actionError: () => actionFailed()?.text ?? null,
    actionNeedsReconnect: () => actionFailed()?.code === 'reauth',
    setActionFailure: (error: unknown) => setActionFailed(actionFailure(error)),
    busy,
    run,
    conflicting,
    conflicts: () => (conflicts.loading ? undefined : conflicts()),
    conflictsLoading: () => conflicts.loading,
    /** Asks the diff to show a file; the time makes asking twice scroll twice. */
    openFile: (file: string, line?: { side: 'LEFT' | 'RIGHT'; number: number }) => setFileRequest({ path: file, line, at: Date.now() }),
    fileRequest,
    mergeSettings: () => mergeSettings() ?? null,
    mergeMethods,
    mergeMethod,
    setMergeMethod,
    /** The merged pull's head branch, once read, and whether Gouda offers to delete it. */
    branch: () => (branch.loading ? null : branch() ?? null),
    reloadBranch,
    post: <T,>(suffix: string, body?: unknown) => api.post<T>(path(suffix), body),
    patch: <T,>(suffix: string, body: unknown) => api.patch<T>(path(suffix), body),
    del: <T,>(suffix: string) => api.del<T>(path(suffix)),
    api,
  }
}

export type Pull = ReturnType<typeof createPull>
