import { createHash } from 'node:crypto'
import { truncateBytes } from '@gouda/plugin-agents/server/context.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { SourceProvider } from '@gouda/plugin-sources/server/provider.ts'
import type { LinearIssueDetail, LinearIssueSummary } from '../contract.ts'
import { linearQuery } from './client.ts'
import { COMMENT_MUTATION, DETAIL_QUERY, identifierFilter, issueDetail, UPDATE_MUTATION, UPDATE_TARGETS_QUERY, type DetailData } from './detail.ts'
import { compareIssues, IDENTIFIER, issueItem, issuesFilter, ISSUES_QUERY, lookupFilter, myIssuesFilter, refsIn, scopesOf, SCOPES_QUERY, type IssueNode, type IssuesData, type ScopesData } from './issues.ts'

/** Linear's detail stays this fresh before it's read again. */
export const DETAIL_TTL_MS = 600_000

/** The most of a description Claude is told while the issue is linked. */
const DESCRIPTION_BYTES = 1500

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The id a comment is posted with, which Linear wants as a UUID: the idempotency key itself when it is one,
 * else a UUID made from it, so a retry posts the same comment.
 */
export function linearCommentId(idempotencyKey: string): string {
  if (UUID.test(idempotencyKey)) return idempotencyKey
  const hex = createHash('sha256').update(idempotencyKey).digest('hex')
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const VIEWER_QUERY = 'query Viewer { viewer { name organization { name } } }'

type CommentData = { commentCreate: { success: boolean } }

type LinearStateNode = { id: string; name: string; type: string; position: number }

type TargetsData = { viewer: { id: string }; issue: { state: { type: string }; team: { states: { nodes: LinearStateNode[] } } } | null }

type UpdateData = { issueUpdate: { success: boolean; issue: { state: { name: string } | null; assignee: { name: string } | null } | null } }

/** The kinds of state every Linear team has, each with states of its own. */
export const LINEAR_STATE_TYPES = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate']

/**
 * The id of the state `wanted` names among a team's: its first state of a type, such as `started`, or the state with
 * that name. Null for a type the issue is already in, so a picked-up issue that's In Review stays there.
 */
export function linearStateFor(wanted: string, currentType: string, states: LinearStateNode[]): string | null {
  const name = wanted.trim().toLowerCase()
  if (LINEAR_STATE_TYPES.includes(name)) {
    if (currentType === name) return null
    const first = states.filter((state) => state.type === name).sort((a, b) => a.position - b.position)[0]
    if (!first) throw new HttpError(422, 'unknown_state', `The issue's team has no ${name} state.`)
    return first.id
  }
  const named = states.find((state) => state.name.toLowerCase() === name)
  if (!named) throw new HttpError(422, 'unknown_state', `The issue's team has no state called ${wanted.trim()}. Its states are ${states.map((state) => state.name).join(', ')}.`)
  return named.id
}

type Viewer = { viewer: { name: string; organization: { name: string } } | null }

/** How many issues a list reads at most, a page of 250 at a time. */
export const LIST_LIMIT = 1_000

/** The issues `filter` matches, most recently updated first, read page by page up to `LIST_LIMIT`. */
async function issuesWhere(apiBase: string, secret: string, filter: unknown): Promise<IssueNode[]> {
  const nodes: IssueNode[] = []
  let after: string | null = null
  do {
    const { issues }: IssuesData = await linearQuery<IssuesData>(apiBase, secret, ISSUES_QUERY, { filter, ...(after ? { after } : {}) })
    nodes.push(...issues.nodes)
    after = issues.pageInfo?.hasNextPage ? issues.pageInfo.endCursor : null
  } while (after && nodes.length < LIST_LIMIT)
  return nodes.slice(0, LIST_LIMIT)
}

export type LinearSourceOptions = {
  apiBase?: string
}

export function linearSource(options: LinearSourceOptions = {}): SourceProvider<LinearIssueSummary, LinearIssueDetail> {
  const apiBase = options.apiBase ?? 'https://api.linear.app'
  return {
    id: 'linear',
    label: 'Linear',
    fields: [{ id: 'key', label: 'Personal API key', placeholder: 'lin_api_…', secret: true }],
    hint: 'Linear → Settings → Security & access → Personal API keys. You can connect more than one workspace.',
    async validate({ key }) {
      const { viewer } = await linearQuery<Viewer>(apiBase, key!, VIEWER_QUERY)
      // An application's token has no viewer.
      if (!viewer) throw new HttpError(422, 'not_personal_key', "That key isn't a person's. Use a personal API key.")
      return { secret: key!, label: `Linear · ${viewer.organization.name}`, account: viewer.name }
    },
    async scopes(conn) {
      return scopesOf(await linearQuery<ScopesData>(apiBase, conn.secret, SCOPES_QUERY))
    },
    async list(conn, scopes, query) {
      return (await issuesWhere(apiBase, conn.secret, issuesFilter(scopes, query))).map((node) => issueItem(conn.id, node))
    },
    async mine(conn, scopes) {
      return (await issuesWhere(apiBase, conn.secret, myIssuesFilter(scopes))).map((node) => issueItem(conn.id, node))
    },
    async lookup(conn, identifiers) {
      const filter = lookupFilter(identifiers)
      if (!filter) return []
      return (await issuesWhere(apiBase, conn.secret, filter)).map((node) => issueItem(conn.id, node))
    },
    compare: compareIssues,
    refsIn,
    canonical(identifier) {
      const match = IDENTIFIER.exec(identifier.trim())
      return match ? `${match[1]!.toUpperCase()}-${Number(match[2])}` : identifier
    },
    async detail(conn, identifier) {
      const filter = identifierFilter(identifier)
      if (!filter) return null
      const { issues } = await linearQuery<DetailData>(apiBase, conn.secret, DETAIL_QUERY, { filter })
      return issues.nodes[0] ? issueDetail(conn.id, issues.nodes[0]) : null
    },
    detailTtlMs: DETAIL_TTL_MS,
    inScopes(item, scopes) {
      return item.detail.scopeIds.some((id) => scopes.includes(id))
    },
    summarize(item) {
      const issue = item.detail
      return {
        id: `linear:${item.connectionId}:${item.identifier}`,
        kind: 'Linear issue',
        label: `${item.identifier} — ${item.title}`,
        details: [`State: ${issue.state.name}`, ...(issue.priority ? [`Priority: ${issue.priorityLabel}`] : []), item.url],
        ...(issue.description ? { body: truncateBytes(issue.description, DESCRIPTION_BYTES) } : {}),
      }
    },
    // Linear's own branch name lets its GitHub integration link the pull request and move the issue along.
    seed(item) {
      return {
        name: `${item.identifier} ${item.title}`,
        branch: item.summary.branchName,
        prompt: `Work on Linear issue ${item.identifier}. Its details are in your context; read more with issue_detail.`,
      }
    },
    async update(conn, item, { assignee, state }) {
      const { viewer, issue } = await linearQuery<TargetsData>(apiBase, conn.secret, UPDATE_TARGETS_QUERY, { id: item.detail.id })
      if (!issue) throw new HttpError(404, 'not_found', `Linear has no issue ${item.identifier}.`)
      const stateId = state ? linearStateFor(state, issue.state.type, issue.team.states.nodes) : null
      const input = {
        ...(assignee === 'me' ? { assigneeId: viewer.id } : assignee === 'none' ? { assigneeId: null } : {}),
        ...(stateId ? { stateId } : {}),
      }
      if (!Object.keys(input).length) return { assignee: item.summary.assignee, state: item.summary.state.name }
      const { issueUpdate } = await linearQuery<UpdateData>(apiBase, conn.secret, UPDATE_MUTATION, { id: item.detail.id, input })
      if (!issueUpdate.success || !issueUpdate.issue) throw new HttpError(502, 'linear_unavailable', "Linear didn't update that issue. Try again.")
      return { assignee: issueUpdate.issue.assignee?.name ?? null, state: issueUpdate.issue.state?.name ?? null }
    },
    // Linear keys comments on the issue's UUID, and takes the idempotency key as the new comment's id.
    async comment(conn, item, { body, parentId, idempotencyKey }) {
      const input = { issueId: item.detail.id, body, id: linearCommentId(idempotencyKey), ...(parentId ? { parentId } : {}) }
      const { commentCreate } = await linearQuery<CommentData>(apiBase, conn.secret, COMMENT_MUTATION, { input })
      if (!commentCreate.success) throw new HttpError(502, 'linear_unavailable', "Linear didn't post that comment. Try again.")
    },
  }
}
