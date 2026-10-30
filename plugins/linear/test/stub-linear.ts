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

/** One of a team's states. */
export type StubState = { id: string; name: string; type: string; position: number; color?: string }

/** Every team's states, unless a workspace says otherwise. */
export const STUB_STATES: StubState[] = [
  { id: 's-backlog', name: 'Backlog', type: 'backlog', position: 0 },
  { id: 's-todo', name: 'Todo', type: 'unstarted', position: 1 },
  { id: 's-progress', name: 'In Progress', type: 'started', position: 2 },
  { id: 's-review', name: 'In Review', type: 'started', position: 3 },
  { id: 's-done', name: 'Done', type: 'completed', position: 4 },
  { id: 's-canceled', name: 'Canceled', type: 'canceled', position: 5 },
]

/** What a workspace holds, found by the key that reads it. */
export type StubWorkspace = {
  teams: Array<{ id: string; name: string }>
  projects: Array<{ id: string; name: string }>
  /** Answered to every `Issues` query whatever its filter, 250 at a time: tests check the filter sent. */
  issues: StubIssue[]
  states?: StubState[]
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

export type StubFailure = 200 | 400 | 401 | 403 | 500

/** Linear's GraphQL API, answering by the operation each query names. */
export async function stubLinear() {
  const state = {
    /** The keys Linear accepts, and whose each is. */
    keys: new Map<string, StubViewer>([['lin_api_acme', { name: 'Ada Lovelace', organization: { name: 'Acme' } }]]),
    workspaces: new Map<string, StubWorkspace>(),
    /**
     * The next request is answered with this status instead. 400 and 200 turn the key down in GraphQL's errors, as
     * Linear does for a key it doesn't know: 400 by the error's `extensions.code`, 200 by its `extensions.type`.
     */
    failNext: null as StubFailure | null,
    /** Every request with one of these keys is answered with its status instead. */
    failFor: new Map<string, StubFailure>(),
    requests: [] as Array<{ query: string; variables: Record<string, unknown>; authorization: string | null }>,
    /** Every comment posted, as `commentCreate` was sent it. */
    comments: [] as Array<{ authorization: string; input: { issueId: string; body: string; id?: string; parentId?: string } }>,
    /** Every update made, as `issueUpdate` was sent it. */
    updates: [] as Array<{ id: string; input: { assigneeId?: string | null; stateId?: string } }>,
  }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const unauthenticated = { errors: [{ message: 'Authentication required, not authenticated', extensions: { code: 'AUTHENTICATION_ERROR' } }] }
  const typedUnauthenticated = { data: null, errors: [{ message: 'Authentication required, not authenticated', extensions: { type: 'authentication error', userPresentableMessage: 'You need to authenticate.' } }] }
  const failureBody = (status: StubFailure) => (status === 500 ? { errors: [{ message: 'Internal server error' }] } : status === 200 ? typedUnauthenticated : unauthenticated)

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
        return send(res, failure, failureBody(failure))
      }
      if (!authorization || !state.keys.has(authorization)) return send(res, 401, unauthenticated)
      const workspace = state.workspaces.get(authorization) ?? { teams: [], projects: [], issues: [] }
      if (/^\s*query Viewer\b/.test(query)) return send(res, 200, { data: { viewer: state.keys.get(authorization) } })
      if (/^\s*query Scopes\b/.test(query)) return send(res, 200, { data: { teams: { nodes: workspace.teams }, projects: { nodes: workspace.projects } } })
      if (/^\s*query Issues\b/.test(query)) {
        const from = Number(variables.after ?? 0)
        const nodes = workspace.issues.slice(from, from + 250)
        return send(res, 200, { data: { issues: { nodes, pageInfo: { hasNextPage: from + nodes.length < workspace.issues.length, endCursor: String(from + nodes.length) } } } })
      }
      if (/^\s*query IssueDetail\b/.test(query)) {
        const { team, number } = (variables.filter ?? {}) as { team?: { key?: { eqIgnoreCase?: string } }; number?: { eq?: number } }
        const identifier = `${team?.key?.eqIgnoreCase?.toUpperCase()}-${number?.eq}`
        const found = workspace.issues.filter((issue) => issue.identifier === identifier)
        return send(res, 200, { data: { issues: { nodes: found.map((issue) => ({ ...NO_DETAIL, ...issue })) } } })
      }
      const viewerId = `user-${authorization}`
      const states = workspace.states ?? STUB_STATES
      if (/^\s*query UpdateTargets\b/.test(query)) {
        const issue = workspace.issues.find((i) => i.id === variables.id)
        return send(res, 200, { data: { viewer: { id: viewerId }, issue: issue ? { state: { type: issue.state.type }, team: { states: { nodes: states } } } : null } })
      }
      if (/^\s*mutation IssueUpdate\b/.test(query)) {
        const { id, input } = variables as (typeof state.updates)[number]
        const issue = workspace.issues.find((i) => i.id === id)
        if (!issue) return send(res, 200, { data: null, errors: [{ message: 'Entity not found' }] })
        state.updates.push({ id, input })
        if (input.assigneeId !== undefined) issue.assignee = input.assigneeId === viewerId ? { name: state.keys.get(authorization)!.name } : null
        const moved = states.find((s) => s.id === input.stateId)
        if (moved) issue.state = { name: moved.name, type: moved.type, color: moved.color ?? '#888888' }
        return send(res, 200, { data: { issueUpdate: { success: true, issue: { state: { name: issue.state.name }, assignee: issue.assignee } } } })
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
