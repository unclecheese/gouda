import { createEffect, createResource, createSignal, on, onCleanup } from 'solid-js'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import {
  sameItem,
  type CachedSourceDetail,
  type ProjectSource,
  type ProjectSourcesChanged,
  type SourceCommentRequest,
  type SourceConnection,
  type SourceItemKey,
  type SourceItemList,
  type SourceLink,
  type SourceLinksChanged,
} from '../contract.ts'
import type { SourcesApi } from './api.ts'

/** The list reads again on window focus at most this often. */
export const FOCUS_THROTTLE_MS = 30_000
const SEARCH_DELAY_MS = 250

export type ListFailure = { code: string; text: string }

const failureOf = (error: unknown): ListFailure =>
  error instanceof ApiError ? { code: error.code, text: error.message } : { code: 'unknown', text: messageOf(error) }

/** The connections, and what a project maps of them, kept current as Settings and Project settings change them. */
export function createProjectSources(api: SourcesApi, projectId: () => string) {
  const [connections, { mutate: setConnections }] = createResource(() => api.get<SourceConnection[]>('/v1/sources/connections'))
  const [mapping, { mutate: setMapping }] = createResource(projectId, (id) => api.get<ProjectSource[]>(`/v1/projects/${encodeURIComponent(id)}/sources`))
  onCleanup(api.on('sources:connections', (next: SourceConnection[]) => setConnections(next)))
  onCleanup(api.on('sources:projects', (changed: ProjectSourcesChanged) => {
    if (changed.projectId === projectId()) setMapping(changed.sources)
  }))
  const providers = () => new Set((mapping() ?? []).map((row) => connections()?.find((c) => c.id === row.connectionId)?.provider))
  return { connections, mapping, providers }
}

/**
 * One project's items from one provider, or with `mine` just those assigned to whoever connected, read on
 * opening, when the search or mapping changes, on window focus (throttled) and on `reload`. A total failure
 * replaces the list rather than emptying it. While `query` is null nothing is read; the first one it gives is read
 * straight away, and each after that once typing pauses.
 */
export function createSourceList(scope: {
  api: SourcesApi
  projectId: () => string
  provider: () => string
  query: () => string | null
  mine?: boolean
  /** Changes whenever the project's mapping does. */
  mapping: () => unknown
}) {
  const [list, setList] = createSignal<SourceItemList | null>(null)
  const [failure, setFailure] = createSignal<ListFailure | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [searched, setSearched] = createSignal(scope.query()?.trim() ?? null)
  let generation = 0
  let loadedAt = 0

  const reload = async () => {
    const mine = ++generation
    setLoading(true)
    loadedAt = Date.now()
    const q = searched() ?? ''
    try {
      const base = `/v1/projects/${encodeURIComponent(scope.projectId())}/sources/${encodeURIComponent(scope.provider())}`
      const got = await scope.api.get<SourceItemList>(scope.mine ? `${base}/mine` : `${base}/items${q ? `?q=${encodeURIComponent(q)}` : ''}`)
      if (mine !== generation) return
      setList(got)
      setFailure(null)
    } catch (error) {
      if (mine !== generation) return
      setList(null)
      setFailure(failureOf(error))
    } finally {
      if (mine === generation) setLoading(false)
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  createEffect(on(scope.query, (query) => {
    clearTimeout(timer)
    if (query == null) return
    if (searched() == null) setSearched(query.trim())
    else timer = setTimeout(() => setSearched(query.trim()), SEARCH_DELAY_MS)
  }, { defer: true }))

  createEffect(on([scope.projectId, scope.provider], () => {
    setList(null)
    setFailure(null)
  }))
  createEffect(on([scope.projectId, scope.provider, searched, scope.mapping], () => searched() != null && void reload()))

  const onFocus = () => {
    if (searched() != null && Date.now() - loadedAt >= FOCUS_THROTTLE_MS) void reload()
  }
  window.addEventListener('focus', onFocus)
  // A key replaced in Settings may be what the list was waiting on.
  const offConnections = scope.api.on('sources:connections', () => {
    if (failure() || list()?.failures.length) void reload()
  })
  onCleanup(() => {
    clearTimeout(timer)
    offConnections()
    window.removeEventListener('focus', onFocus)
  })

  return { list, failure, loading, reload }
}

/**
 * One item read in full: from the service's cache while it's fresh, else read again. A refresh that
 * fails keeps what's on screen and says why, whether the service answered with its kept copy or not
 * at all.
 */
export function createSourceDetail(scope: { api: SourcesApi; key: SourceItemKey }) {
  const { provider, connectionId, identifier } = scope.key
  const base = `/v1/sources/${encodeURIComponent(provider)}/items/${encodeURIComponent(identifier)}`
  const connection = `connection=${encodeURIComponent(connectionId)}`
  const [item, setItem] = createSignal<CachedSourceDetail | null>(null)
  const [failure, setFailure] = createSignal<ListFailure | null>(null)
  const [refreshFailure, setRefreshFailure] = createSignal<ListFailure | null>(null)
  const [refreshing, setRefreshing] = createSignal(false)
  const [posting, setPosting] = createSignal(false)
  const [postFailure, setPostFailure] = createSignal<string | null>(null)
  let generation = 0

  const load = async (refresh: boolean) => {
    const mine = ++generation
    setRefreshing(true)
    try {
      const got = await scope.api.get<CachedSourceDetail>(`${base}?${connection}${refresh ? '&refresh=1' : ''}`)
      if (mine !== generation) return
      setItem(got)
      setFailure(null)
      setRefreshFailure(null)
    } catch (error) {
      if (mine !== generation) return
      if (item()) setRefreshFailure(failureOf(error))
      else setFailure(failureOf(error))
    } finally {
      if (mine === generation) setRefreshing(false)
    }
  }

  const comment = async (body: string, parentId?: string): Promise<boolean> => {
    setPosting(true)
    setPostFailure(null)
    try {
      const got = await scope.api.post<CachedSourceDetail>(`${base}/comments?${connection}`, { body, ...(parentId ? { parentId } : {}) } satisfies SourceCommentRequest)
      generation++
      setItem(got)
      setRefreshFailure(null)
      setRefreshing(false)
      return true
    } catch (error) {
      setPostFailure(failureOf(error).text)
      return false
    } finally {
      setPosting(false)
    }
  }

  /** Why the issue on screen may be out of date. */
  const stale = (): ListFailure | null => {
    const kept = item()?.stale
    return refreshFailure() ?? (kept ? { code: kept.error, text: kept.message } : null)
  }

  const readPart = <T>(id: string) => scope.api.get<T>(`${base}/parts/${encodeURIComponent(id)}?${connection}`)

  void load(false)
  return { item, failure, stale, refreshing, posting, postFailure, refresh: () => load(true), comment, readPart }
}

/** The items a worktree links, kept current as they're linked and unlinked anywhere. Empty without a worktree. */
export function createWorktreeLinks(api: SourcesApi, worktreeId: () => string | null) {
  const [links, { mutate }] = createResource(worktreeId, (id) => api.get<SourceLink[]>(`/v1/worktrees/${encodeURIComponent(id)}/links`))
  onCleanup(api.on('sources:links', (changed: SourceLinksChanged) => {
    if (changed.worktreeId === worktreeId()) mutate(changed.links)
  }))
  const base = () => `/v1/worktrees/${encodeURIComponent(worktreeId()!)}/links`
  return {
    linked: (key: SourceItemKey) => !!worktreeId() && (links.error ? [] : links() ?? []).some((link) => sameItem(link, key)),
    link: async (key: SourceItemKey) => mutate(await api.post<SourceLink[]>(base(), key)),
    unlink: async ({ provider, connectionId, identifier }: SourceItemKey) => {
      const query = new URLSearchParams({ provider, connection: connectionId, identifier })
      mutate(await api.del<SourceLink[]>(`${base()}?${query}`))
    },
  }
}
