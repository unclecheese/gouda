import { createEffect, createSignal, on, onCleanup } from 'solid-js'
import type { ListedPull, PullListFilter, PullListPage, PullListStale, PullListState, PullsChanged } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'
import { actionFailure, type ActionFailure } from '../pr/model.ts'
import { SEARCHED } from './model.ts'

export type PullListScope = {
  api: GitHubApi
  projectId: () => string
  /** `owner/name`. */
  repo: () => string
  state: () => PullListState
  filter: () => PullListFilter
}

/**
 * One project's PR list for a tab and filter, loaded when either changes and page by page after that.
 * Open lists re-read on window focus; those served from Gouda's mirror also re-read when it changes.
 */
export function createPullList(scope: PullListScope) {
  const [pulls, setPulls] = createSignal<ListedPull[] | null>(null)
  const [more, setMore] = createSignal(false)
  const [stale, setStale] = createSignal<PullListStale | null>(null)
  const [page, setPage] = createSignal(1)
  const [loading, setLoading] = createSignal(false)
  const [failure, setFailure] = createSignal<ActionFailure | null>(null)
  let generation = 0

  const fetchPage = async (n: number) => {
    const mine = ++generation
    setLoading(true)
    try {
      const query = `state=${scope.state()}&filter=${scope.filter()}${n > 1 ? `&page=${n}` : ''}`
      const got = await scope.api.get<PullListPage>(`/v1/projects/${encodeURIComponent(scope.projectId())}/pulls?${query}`)
      if (mine !== generation) return
      setPulls((held) => (n > 1 ? [...(held ?? []), ...got.pulls] : got.pulls))
      setMore(got.more)
      if (n === 1) setStale(got.stale)
      setPage(n)
      setFailure(null)
    } catch (error) {
      if (mine === generation) setFailure(actionFailure(error))
    } finally {
      if (mine === generation) setLoading(false)
    }
  }
  const reload = () => fetchPage(1)

  createEffect(on([scope.projectId, scope.state, scope.filter], () => {
    setPulls(null)
    setMore(false)
    setStale(null)
    void reload()
  }))

  const open = () => scope.state() === 'open'
  const mirrored = () => open() && !SEARCHED.has(scope.filter())
  const offPulls = scope.api.on('github:pulls', (payload: PullsChanged) => {
    if (payload?.repo === scope.repo().toLowerCase() && mirrored()) void reload()
  })
  const offLinks = scope.api.on('github:prs', () => {
    if (mirrored()) void reload()
  })
  const onFocus = () => open() && void reload()
  window.addEventListener('focus', onFocus)
  onCleanup(() => {
    offPulls()
    offLinks()
    window.removeEventListener('focus', onFocus)
  })

  return {
    pulls,
    more,
    stale,
    loading,
    failure,
    reload,
    loadMore: () => fetchPage(page() + 1),
  }
}
