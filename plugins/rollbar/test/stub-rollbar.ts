import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

type Raw = Record<string, unknown>

/** What a project token reads: its project, its active items, and each item's occurrences by item id. */
export type StubProject = {
  project: { id: number; name: string }
  items: Raw[]
  instances: Record<string, Raw[]>
}

const PER_PAGE = 100

/** Rollbar's REST API, answering each project token with its project. */
export async function stubRollbar() {
  const state = {
    projects: new Map<string, StubProject>(),
    /** The next request is answered with this status instead. */
    failNext: null as 401 | 403 | 429 | 500 | null,
    /** Every request with one of these tokens is answered with its status instead. */
    failFor: new Map<string, 401 | 403 | 429 | 500>(),
    requests: [] as Array<{ path: string; token: string | null }>,
  }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const ok = (res: ServerResponse, result: unknown) => send(res, 200, { err: 0, result })
  const missing = (res: ServerResponse) => send(res, 404, { err: 1, message: 'Not found' })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    const token = (req.headers['x-rollbar-access-token'] as string | undefined) ?? null
    state.requests.push({ path: `${url.pathname}${url.search}`, token })
    if (req.method !== 'GET' || !url.pathname.startsWith('/api/1/')) return missing(res)
    const failure = state.failNext ?? (token ? state.failFor.get(token) : undefined)
    if (failure) {
      state.failNext = null
      return send(res, failure, { err: 1, message: failure === 429 ? 'Rate limit exceeded' : failure === 500 ? 'Internal error' : 'Invalid access token' })
    }
    const project = token ? state.projects.get(token) : undefined
    if (!project) return send(res, 401, { err: 1, message: 'Invalid access token' })
    const path = url.pathname.slice('/api/1'.length)
    const itemById = (id: string) => project.items.find((item) => String(item.id) === id)
    let match: RegExpExecArray | null
    if (path === '/project') return ok(res, project.project)
    if (path === '/items') {
      if (url.searchParams.get('status') !== 'active') return send(res, 400, { err: 1, message: 'Ask for active items' })
      const page = Number(url.searchParams.get('page') ?? 1)
      return ok(res, { items: project.items.slice((page - 1) * PER_PAGE, page * PER_PAGE), page, total_count: project.items.length })
    }
    if ((match = /^\/item_by_counter\/(\d+)$/.exec(path))) {
      const item = project.items.find((i) => String(i.counter) === match![1])
      if (!item) return missing(res)
      res.writeHead(301, { location: `/api/1/item/${item.id}`, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ err: 0, result: { itemId: item.id, path: `/api/1/item/${item.id}` } }))
    }
    if ((match = /^\/item\/(\d+)$/.exec(path))) {
      const item = itemById(match[1]!)
      return item ? ok(res, item) : missing(res)
    }
    if ((match = /^\/item\/(\d+)\/instances$/.exec(path))) {
      if (!itemById(match[1]!)) return missing(res)
      const limit = Number(url.searchParams.get('limit') ?? 20)
      return ok(res, { instances: (project.instances[match[1]!] ?? []).slice(0, limit) })
    }
    if ((match = /^\/instance\/(\d+)$/.exec(path))) {
      const found = Object.values(project.instances).flat().find((instance) => String(instance.id) === match![1])
      return found ? ok(res, found) : missing(res)
    }
    missing(res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    state,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
