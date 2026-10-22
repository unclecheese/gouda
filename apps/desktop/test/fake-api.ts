import type { ApiClient, EventHandler, RequestOptions } from '../src/api/client.ts'

/**
 * An in-memory ApiClient: GETs read from `routes`, everything else is recorded. A route holding an Error throws it,
 * and a POST or PUT route holding a function answers with what it returns for the body (and, for a POST, the options).
 * A `blob` route holds a Blob, or a promise of one to hold the response open. Projects have no badges unless given.
 */
export function fakeApi(given: Record<string, unknown>) {
  const routes: Record<string, unknown> = {
    '/v1/settings': { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, needsInputSound: null },
    '/v1/usage/limits': { available: true, limits: [] },
    '/v1/docker/summaries': [],
    '/v1/database/available': {},
    '/v1/dev-server/configured': [],
    '/v1/github/stacks': {},
    '/v1/sources/providers': [],
    '/v1/sources/connections': [],
    ...given,
  }
  const handlers = new Map<string, Set<EventHandler>>()
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const api: ApiClient = {
    async get<T>(path: string) {
      calls.push({ method: 'GET', path })
      if (!(path in routes) && /^\/v1\/projects\/[^/]+\/badges$/.test(path)) return { badges: [] } as T
      if (!(path in routes)) throw new Error(`no fake route for ${path}`)
      if (routes[path] instanceof Error) throw routes[path]
      return structuredClone(routes[path]) as T
    },
    async blob(path: string) {
      calls.push({ method: 'GET', path })
      if (!(path in routes)) throw new Error(`no fake route for ${path}`)
      if (routes[path] instanceof Error) throw routes[path]
      return (await routes[path]) as Blob
    },
    async post<T>(path: string, body?: unknown, options?: RequestOptions) {
      calls.push({ method: 'POST', path, body })
      const route = routes[`POST ${path}`]
      if (route instanceof Error) throw route
      if (typeof route === 'function') return (await route(body, options ?? {})) as T
      return (route ?? null) as T
    },
    async put<T>(path: string, body: unknown) {
      calls.push({ method: 'PUT', path, body })
      const route = routes[`PUT ${path}`]
      if (route instanceof Error) throw route
      if (typeof route === 'function') return (await route(body)) as T
      return (route ?? null) as T
    },
    async patch<T>(path: string, body: unknown) {
      calls.push({ method: 'PATCH', path, body })
      if (routes[`PATCH ${path}`] instanceof Error) throw routes[`PATCH ${path}`]
      return (routes[`PATCH ${path}`] ?? null) as T
    },
    async del<T>(path: string) {
      calls.push({ method: 'DELETE', path })
      if (routes[`DELETE ${path}`] instanceof Error) throw routes[`DELETE ${path}`]
      return (routes[`DELETE ${path}`] ?? null) as T
    },
    socketUrl: (path) => `ws://fake${path}`,
    on(channel, handler) {
      const set = handlers.get(channel) ?? new Set()
      set.add(handler)
      handlers.set(channel, set)
      return () => set.delete(handler)
    },
  }
  return {
    api,
    routes,
    calls,
    emit(channel: string, payload: unknown) {
      for (const handler of handlers.get(channel) ?? []) handler(payload, channel)
    },
  }
}
