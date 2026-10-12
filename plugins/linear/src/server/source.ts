import { createHash } from 'node:crypto'
import { truncateBytes } from '@gouda/plugin-agents/server/context.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { SourceProvider } from '@gouda/plugin-sources/server/provider.ts'
import type { LinearIssueDetail, LinearIssueSummary } from '../contract.ts'
import { linearQuery } from './client.ts'
import { COMMENT_MUTATION, DETAIL_QUERY, identifierFilter, issueDetail, type DetailData } from './detail.ts'
import { compareIssues, IDENTIFIER, issueItem, issuesFilter, ISSUES_QUERY, lookupFilter, myIssuesFilter, scopesOf, SCOPES_QUERY, type IssuesData, type ScopesData } from './issues.ts'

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

type Viewer = { viewer: { name: string; organization: { name: string } } | null }

export type LinearSourceOptions = {
  apiBase?: string
}

export function linearSource(options: LinearSourceOptions = {}): SourceProvider {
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
      const { issues } = await linearQuery<IssuesData>(apiBase, conn.secret, ISSUES_QUERY, { filter: issuesFilter(scopes, query) })
      return issues.nodes.map((node) => issueItem(conn.id, node))
    },
    async mine(conn, scopes) {
      const { issues } = await linearQuery<IssuesData>(apiBase, conn.secret, ISSUES_QUERY, { filter: myIssuesFilter(scopes) })
      return issues.nodes.map((node) => issueItem(conn.id, node))
    },
    async lookup(conn, identifiers) {
      const filter = lookupFilter(identifiers)
      if (!filter) return []
      const { issues } = await linearQuery<IssuesData>(apiBase, conn.secret, ISSUES_QUERY, { filter })
      return issues.nodes.map((node) => issueItem(conn.id, node))
    },
    compare: compareIssues,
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
      return (item.detail as LinearIssueDetail).scopeIds.some((id) => scopes.includes(id))
    },
    summarize(item) {
      const issue = item.detail as LinearIssueDetail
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
        branch: (item.summary as LinearIssueSummary).branchName,
        prompt: `Work on Linear issue ${item.identifier}. Its details are in your context; read more with issue_detail.`,
      }
    },
    // Linear keys comments on the issue's UUID, and takes the idempotency key as the new comment's id.
    async comment(conn, item, { body, parentId, idempotencyKey }) {
      const input = { issueId: (item.detail as LinearIssueDetail).id, body, id: linearCommentId(idempotencyKey), ...(parentId ? { parentId } : {}) }
      const { commentCreate } = await linearQuery<CommentData>(apiBase, conn.secret, COMMENT_MUTATION, { input })
      if (!commentCreate.success) throw new HttpError(502, 'linear_unavailable', "Linear didn't post that comment. Try again.")
    },
  }
}
