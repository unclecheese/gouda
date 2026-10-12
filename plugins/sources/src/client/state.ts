import { createEffect, createResource, createSignal, on, onCleanup } from 'solid-js'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import type { ProjectSource, ProjectSourcesChanged, SourceConnection, SourceItemList } from '../contract.ts'
import type { SourcesApi } from './api.ts'

/** The list reads again on window focus at most this often. */
export const FOCUS_THROTTLE_MS = 30_000
const SEARCH_DELAY_MS = 250

export type ListFailure = { code: string; text: string }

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
 * replaces the list rather than emptying it.
 */
export function createSourceList(scope: {
  api: SourcesApi
  projectId: () => string
  provider: () => string
  query: () => string
  mine?: boolean
  /** Changes whenever the project's mapping does. */
  mapping: () => unknown
}) {
  const [list, setList] = createSignal<SourceItemList | null>(null)
  const [failure, setFailure] = createSignal<ListFailure | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [searched, setSearched] = createSignal(scope.query().trim())
  let generation = 0
  let loadedAt = 0

  const reload = async () => {
    const mine = ++generation
    setLoading(true)
    loadedAt = Date.now()
    const q = searched()
    try {
      const base = `/v1/projects/${encodeURIComponent(scope.projectId())}/sources/${encodeURIComponent(scope.provider())}`
      const got = await scope.api.get<SourceItemList>(scope.mine ? `${base}/mine` : `${base}/items${q ? `?q=${encodeURIComponent(q)}` : ''}`)
      if (mine !== generation) return
      setList(got)
      setFailure(null)
    } catch (error) {
      if (mine !== generation) return
      setList(null)
      setFailure(error instanceof ApiError ? { code: error.code, text: error.message } : { code: 'unknown', text: messageOf(error) })
    } finally {
      if (mine === generation) setLoading(false)
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  createEffect(on(scope.query, (query) => {
    clearTimeout(timer)
    timer = setTimeout(() => setSearched(query.trim()), SEARCH_DELAY_MS)
  }, { defer: true }))

  createEffect(on([scope.projectId, scope.provider], () => {
    setList(null)
    setFailure(null)
  }))
  createEffect(on([scope.projectId, scope.provider, searched, scope.mapping], () => void reload()))

  const onFocus = () => {
    if (Date.now() - loadedAt >= FOCUS_THROTTLE_MS) void reload()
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
