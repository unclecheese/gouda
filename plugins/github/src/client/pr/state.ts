import { createMemo, createResource, createSignal, onCleanup } from 'solid-js'
import type { PrSynced, PullConflicts, PullDetail } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'
import { actionFailure, reviewDecision, type ActionFailure } from './model.ts'

export type PullScope = { api: GitHubApi; repo: string; number: number }

/** One pull request as the tool reads it: the detail, re-read on `pr-synced` and window focus, and every action's outcome. */
export function createPull(scope: PullScope) {
  const { api, repo, number } = scope
  const repoKey = repo.toLowerCase()
  const path = (suffix = '') => `/v1/github/repos/${repo}/pulls/${number}${suffix}`
  const [detail, setDetail] = createSignal<PullDetail | null>(null)
  const [loadFailure, setLoadFailure] = createSignal<ActionFailure | null>(null)
  const [actionFailed, setActionFailed] = createSignal<ActionFailure | null>(null)
  const [busy, setBusy] = createSignal<string | null>(null)

  const load = async (force = false) => {
    try {
      setDetail(await api.get<PullDetail>(path(force ? '?force=1' : '')))
      setLoadFailure(null)
    } catch (error) {
      if (!detail()) setLoadFailure(actionFailure(error))
    }
  }
  void load()

  const listeners: Array<() => void> = []
  const on = (channel: string, handler: (payload: PrSynced) => void) => listeners.push(api.on(channel, handler))
  const mine = (payload: { repo?: string; number?: number }) => payload?.repo?.toLowerCase() === repoKey && payload.number === number
  on('github:pr-synced', (payload) => mine(payload) && void load())
  const onFocus = () => void load()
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
  const [fileRequest, setFileRequest] = createSignal<{ path: string; at: number } | null>(null)
  const [mergeMethod, setMergeMethod] = createSignal('squash')

  /** Runs an action, re-reads the pull after it, and keeps its failure for the overview to show. */
  const run = async (name: string, work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(name)
    setActionFailed(null)
    try {
      await work()
      await load()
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
    openFile: (file: string) => setFileRequest({ path: file, at: Date.now() }),
    fileRequest,
    mergeMethod,
    setMergeMethod,
    post: <T,>(suffix: string, body?: unknown) => api.post<T>(path(suffix), body),
    del: <T,>(suffix: string) => api.del<T>(path(suffix)),
    api,
  }
}

export type Pull = ReturnType<typeof createPull>
