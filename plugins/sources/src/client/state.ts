import { createEffect, createSignal, on, onCleanup } from 'solid-js'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import type { SourceItemList } from '../contract.ts'
import type { SourcesApi } from './api.ts'

/** The list reads again on window focus at most this often. */
export const FOCUS_THROTTLE_MS = 30_000
const SEARCH_DELAY_MS = 250

export type ListFailure = { code: string; text: string }

/**
 * One project's items from one provider, read on opening, when the search or mapping changes, on window
 * focus (throttled) and on `reload`. A total failure replaces the list rather than emptying it.
 */
export function createSourceList(scope: {
  api: SourcesApi
  projectId: () => string
  provider: () => string
  query: () => string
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
      const got = await scope.api.get<SourceItemList>(
        `/v1/projects/${encodeURIComponent(scope.projectId())}/sources/${encodeURIComponent(scope.provider())}/items${q ? `?q=${encodeURIComponent(q)}` : ''}`,
      )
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
