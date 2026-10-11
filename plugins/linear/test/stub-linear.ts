import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** Who a key belongs to, as Linear's `viewer` describes them. Null for an application's token. */
export type StubViewer = { name: string; organization: { name: string } } | null

/** A Linear issue as the `Issues` query returns it. */
export type StubIssue = {
  id: string
  identifier: string
  title: string
  url: string
  branchName: string
  priority: number
  priorityLabel: string
  updatedAt: string
  state: { name: string; type: string; color: string }
  assignee: { name: string } | null
  labels: { nodes: Array<{ name: string; color: string }> }
}

/** What a workspace holds, found by the key that reads it. */
export type StubWorkspace = {
  teams: Array<{ id: string; name: string }>
  projects: Array<{ id: string; name: string }>
  /** Answered to every `Issues` query whatever its filter: tests check the filter sent. */
  issues: StubIssue[]
}

const PRIORITY_LABELS = ['No priority', 'Urgent', 'High', 'Medium', 'Low']

/** An issue in the `Issues` query's shape, `ENG-1` In Progress with no priority unless `given` says otherwise. */
export function stubIssue(given: Partial<StubIssue> = {}): StubIssue {
  const identifier = given.identifier ?? 'ENG-1'
  const priority = given.priority ?? 0
  return {
    id: `uuid-${identifier}`,
    identifier,
    title: `Issue ${identifier}`,
    url: `https://linear.app/acme/issue/${identifier.toLowerCase()}`,
    branchName: `ada/${identifier.toLowerCase()}`,
    priority,
    priorityLabel: PRIORITY_LABELS[priority]!,
    updatedAt: '2026-10-01T00:00:00.000Z',
    state: { name: 'In Progress', type: 'started', color: '#f2c94c' },
    assignee: null,
    labels: { nodes: [] },
    ...given,
  }
}

/** Linear's GraphQL API, answering by the operation each query names. */
export async function stubLinear() {
  const state = {
    /** The keys Linear accepts, and whose each is. */
    keys: new Map<string, StubViewer>([['lin_api_acme', { name: 'Ada Lovelace', organization: { name: 'Acme' } }]]),
    workspaces: new Map<string, StubWorkspace>(),
    /** The next request is answered with this status instead. */
    failNext: null as 401 | 403 | 500 | null,
    /** Every request with one of these keys is answered with its status instead. */
    failFor: new Map<string, 401 | 403 | 500>(),
    requests: [] as Array<{ query: string; variables: Record<string, unknown>; authorization: string | null }>,
  }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const unauthenticated = { errors: [{ message: 'Authentication required, not authenticated', extensions: { code: 'AUTHENTICATION_ERROR' } }] }

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/graphql') return send(res, 404, { message: 'Not Found' })
      const { query, variables = {} } = JSON.parse(raw) as { query: string; variables?: Record<string, unknown> }
      const authorization = req.headers.authorization ?? null
      state.requests.push({ query, variables, authorization })
      const failure = state.failNext ?? (authorization ? state.failFor.get(authorization) : undefined)
      if (failure) {
        state.failNext = null
        return send(res, failure, failure === 500 ? { errors: [{ message: 'Internal server error' }] } : unauthenticated)
      }
      if (!authorization || !state.keys.has(authorization)) return send(res, 401, unauthenticated)
      const workspace = state.workspaces.get(authorization) ?? { teams: [], projects: [], issues: [] }
      if (/^\s*query Viewer\b/.test(query)) return send(res, 200, { data: { viewer: state.keys.get(authorization) } })
      if (/^\s*query Scopes\b/.test(query)) return send(res, 200, { data: { teams: { nodes: workspace.teams }, projects: { nodes: workspace.projects } } })
      if (/^\s*query Issues\b/.test(query)) return send(res, 200, { data: { issues: { nodes: workspace.issues } } })
      send(res, 400, { errors: [{ message: `The stub doesn't answer ${query}` }] })
    })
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
