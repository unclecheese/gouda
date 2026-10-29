import { createEffect, createSignal, on, onCleanup } from 'solid-js'
import { viewFilter, type ListedPull, type PullListPage, type PullListStale, type PullListState, type PullsChanged } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'
import { actionFailure, type ActionFailure } from '../pr/model.ts'
import { SEARCHED } from './model.ts'

export type PullListScope = {
  api: GitHubApi
  projectId: () => string
  /** `owner/name`. */
  repo: () => string
  state: () => PullListState
  /** The view's GitHub search terms, empty for every pull request, or null until the view is known. */
  query: () => string | null
}

type Held = { pulls: ListedPull[]; more: boolean; stale: PullListStale | null; page: number }

/** Each list as last read, by API client, then by project, tab and view. */
const lists = new WeakMap<GitHubApi, Map<string, Held>>()

/**
 * One project's PR list for a tab and view, loaded when either changes and page by page after that. A list read
 * before shows as it was while it's read again, rather than starting empty. A view a filter answers asks for that
 * filter, which Gouda's mirror may serve; any other searches GitHub with its terms. Open lists re-read on window
 * focus; those served from the mirror also re-read when it changes.
 */
export function createPullList(scope: PullListScope) {
  const held = lists.get(scope.api) ?? new Map<string, Held>()
  lists.set(scope.api, held)
  const keyOf = () => `${scope.projectId()}\n${scope.state()}\n${scope.query()}`
  const [pulls, setPulls] = createSignal<ListedPull[] | null>(null)
  const [more, setMore] = createSignal(false)
  const [stale, setStale] = createSignal<PullListStale | null>(null)
  const [page, setPage] = createSignal(1)
  const [loading, setLoading] = createSignal(false)
  const [failure, setFailure] = createSignal<ActionFailure | null>(null)
  let generation = 0

  const fetchPage = async (n: number) => {
    const mine = ++generation
    const key = keyOf()
    setLoading(true)
    try {
      const terms = scope.query() ?? ''
      const filter = viewFilter(terms) ?? 'all'
      const query = `state=${scope.state()}&filter=${filter}${terms && filter === 'all' ? `&q=${encodeURIComponent(terms)}` : ''}${n > 1 ? `&page=${n}` : ''}`
      const got = await scope.api.get<PullListPage>(`/v1/projects/${encodeURIComponent(scope.projectId())}/pulls?${query}`)
      if (mine !== generation) return
      setPulls((shown) => (n > 1 ? [...(shown ?? []), ...got.pulls] : got.pulls))
      setMore(got.more)
      if (n === 1) setStale(got.stale)
      setPage(n)
      setFailure(null)
      held.set(key, { pulls: pulls()!, more: got.more, stale: stale(), page: n })
    } catch (error) {
      if (mine === generation) setFailure(actionFailure(error))
    } finally {
      if (mine === generation) setLoading(false)
    }
  }
  const reload = () => fetchPage(1)

  createEffect(on([scope.projectId, scope.state, scope.query], ([, , query]) => {
    if (query == null) return
    const last = held.get(keyOf())
    setPulls(last?.pulls ?? null)
    setMore(last?.more ?? false)
    setStale(last?.stale ?? null)
    setPage(last?.page ?? 1)
    void reload()
  }))

  const open = () => scope.state() === 'open'
  const mirrored = () => {
    const terms = scope.query()
    const filter = terms ? viewFilter(terms) : 'all'
    return open() && terms != null && filter != null && !SEARCHED.has(filter)
  }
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
