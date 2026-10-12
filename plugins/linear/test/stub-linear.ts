import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { DetailNode } from '../src/server/detail.ts'

/** Who a key belongs to, as Linear's `viewer` describes them. Null for an application's token. */
export type StubViewer = { name: string; organization: { name: string } } | null

/** What only the `IssueDetail` query asks for. */
type StubDetailFields = Omit<DetailNode, keyof StubIssueFields>

type StubIssueFields = {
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
  labels: { nodes: Array<{ id?: string; name: string; color: string }> }
}

/** A Linear issue as the `Issues` query returns it, and with whatever it holds of the rest, as `IssueDetail` does. */
export type StubIssue = StubIssueFields & Partial<StubDetailFields>

/** What a workspace holds, found by the key that reads it. */
export type StubWorkspace = {
  teams: Array<{ id: string; name: string }>
  projects: Array<{ id: string; name: string }>
  /** Answered to every `Issues` query whatever its filter: tests check the filter sent. */
  issues: StubIssue[]
}

const NO_DETAIL: StubDetailFields = {
  description: null,
  estimate: null,
  dueDate: null,
  createdAt: '2026-09-01T00:00:00.000Z',
  creator: null,
  team: null,
  project: null,
  cycle: null,
  attachments: { nodes: [] },
  parent: null,
  children: { nodes: [] },
  relations: { nodes: [] },
  inverseRelations: { nodes: [] },
  comments: { nodes: [] },
  history: { nodes: [] },
}

const PRIORITY_LABELS = ['No priority', 'Urgent', 'High', 'Medium', 'Low']

/**
 * An issue in the `Issues` query's shape, `ENG-1` In Progress with no priority unless `given` says otherwise. Its team
 * is `t-` and its key in lower case, as the workspaces tests set up name them.
 */
export function stubIssue(given: Partial<StubIssue> = {}): StubIssue {
  const identifier = given.identifier ?? 'ENG-1'
  const priority = given.priority ?? 0
  const key = identifier.split('-')[0]!
  return {
    team: { id: `t-${key.toLowerCase()}`, key, name: key },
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
    /** Every comment posted, as `commentCreate` was sent it. */
    comments: [] as Array<{ authorization: string; input: { issueId: string; body: string; id?: string; parentId?: string } }>,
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
      if (/^\s*query IssueDetail\b/.test(query)) {
        const { team, number } = (variables.filter ?? {}) as { team?: { key?: { eqIgnoreCase?: string } }; number?: { eq?: number } }
        const identifier = `${team?.key?.eqIgnoreCase?.toUpperCase()}-${number?.eq}`
        const found = workspace.issues.filter((issue) => issue.identifier === identifier)
        return send(res, 200, { data: { issues: { nodes: found.map((issue) => ({ ...NO_DETAIL, ...issue })) } } })
      }
      if (/^\s*mutation CommentCreate\b/.test(query)) {
        const input = variables.input as (typeof state.comments)[number]['input']
        const issue = workspace.issues.find((i) => i.id === input.issueId)
        if (!issue) return send(res, 200, { data: null, errors: [{ message: 'Entity not found' }] })
        state.comments.push({ authorization, input })
        const comment = { id: input.id ?? `comment-${state.comments.length}`, body: input.body, createdAt: new Date().toISOString(), user: state.keys.get(authorization) ?? null, parent: input.parentId ? { id: input.parentId } : null }
        issue.comments = { nodes: [...(issue.comments?.nodes ?? []), comment] }
        return send(res, 200, { data: { commentCreate: { success: true } } })
      }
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
