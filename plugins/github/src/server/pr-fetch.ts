import type { GitHubClient } from './client.ts'
import { failure } from './errors.ts'

// One pull request's detail, fetched completely before anything is written: a single GraphQL query
// for the scalars and the first page of every connection, then cursor continuation until each
// connection is exhausted.

const PAGE_SIZE = 100

type PageInfo = { endCursor: string | null; hasNextPage: boolean }
type Connection<T> = { pageInfo: PageInfo; nodes: T[] }

type GqlActor = { login: string } | null
export type GqlLabel = { name: string; color: string | null }
export type GqlReview = { id: string; author: GqlActor; state: string; bodyHTML: string | null; submittedAt: string | null }
export type GqlReviewRequest = { id: string; requestedReviewer: { login?: string; name?: string; slug?: string } | null }
export type GqlComment = { id: string; author: GqlActor; bodyHTML: string | null; createdAt: string | null }
export type GqlCommit = {
  commit: { oid: string; messageHeadline: string; committedDate: string | null; author: { name: string | null; user: { login: string } | null } | null }
}
export type GqlThreadComment = { id: string; databaseId: number | null; author: GqlActor; bodyHTML: string | null; createdAt: string | null }
type GqlThreadFields = { id: string; isResolved: boolean; path: string | null; line: number | null; diffSide: string | null }
export type GqlThread = GqlThreadFields & { comments: GqlThreadComment[] }
export type GqlContext =
  | {
      __typename: 'CheckRun'
      id: string
      name: string
      status: string | null
      conclusion: string | null
      detailsUrl: string | null
      checkSuite: { workflowRun: { databaseId: number | null } | null } | null
    }
  | { __typename: 'StatusContext'; id: string; context: string; state: string | null; targetUrl: string | null }

type PullScalars = {
  id: string
  number: number
  title: string
  state: string
  isDraft: boolean
  body: string | null
  bodyHTML: string | null
  lastEditedAt: string | null
  headRefOid: string | null
  author: GqlActor
  baseRefName: string | null
  headRefName: string | null
  updatedAt: string | null
  mergeable: string | null
  mergeStateStatus: string | null
  reviewDecision: string | null
  autoMergeRequest: { mergeMethod: string } | null
}

export type PullComposite = PullScalars & {
  labels: GqlLabel[]
  reviews: GqlReview[]
  reviewRequests: GqlReviewRequest[]
  comments: GqlComment[]
  commits: GqlCommit[]
  threads: GqlThread[]
  checks: GqlContext[]
}

const PAGE_INFO = 'pageInfo { endCursor hasNextPage }'
const THREAD_COMMENT_NODES = 'id databaseId author { login } bodyHTML createdAt'
const CONTEXT_NODES = `__typename
  ... on CheckRun { id name status conclusion detailsUrl checkSuite { workflowRun { databaseId } } }
  ... on StatusContext { id context state targetUrl }`

const page = (field: string, nodes: string, after: boolean) =>
  `${field}(first: ${PAGE_SIZE}${after ? ', after: $after' : ''}) { ${PAGE_INFO} nodes { ${nodes} } }`

const PULL_CONNECTIONS = {
  labels: { field: 'labels', nodes: 'name color', identity: (n: GqlLabel) => n.name },
  reviews: { field: 'reviews', nodes: 'id author { login } state bodyHTML submittedAt', identity: (n: GqlReview) => n.id },
  reviewRequests: { field: 'reviewRequests', nodes: 'id requestedReviewer { ... on User { login } ... on Team { name slug } }', identity: (n: GqlReviewRequest) => n.id },
  comments: { field: 'comments', nodes: 'id author { login } bodyHTML createdAt', identity: (n: GqlComment) => n.id },
  commits: { field: 'commits', nodes: 'commit { oid messageHeadline committedDate author { name user { login } } }', identity: (n: GqlCommit) => n.commit?.oid },
  reviewThreads: {
    field: 'reviewThreads',
    nodes: `id isResolved path line diffSide ${page('comments', THREAD_COMMENT_NODES, false)}`,
    identity: (n: GqlThreadFields) => n.id,
  },
} as const

const SCALARS = `id number title state isDraft body bodyHTML lastEditedAt headRefOid author { login } baseRefName headRefName updatedAt
      mergeable mergeStateStatus reviewDecision autoMergeRequest { mergeMethod }`

const FIRST_QUERY = `
query PR($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      ${SCALARS}
      ${Object.entries(PULL_CONNECTIONS).map(([alias, c]) => `${alias}: ${page(c.field, c.nodes, false)}`).join('\n      ')}
      latestCommit: commits(last: 1) { nodes { commit { statusCheckRollup { id ${page('contexts', CONTEXT_NODES, false)} } } } }
    }
  }
}`

const continuationQuery = (ownerType: string, field: string, nodes: string) =>
  `query Page($id: ID!, $after: String!) { node(id: $id) { ... on ${ownerType} { page: ${page(field, nodes, true)} } } }`

const malformed = () => failure(502, 'github_unavailable')

const isConnection = (value: unknown): value is Connection<unknown> => {
  if (!value || typeof value !== 'object') return false
  const { nodes, pageInfo } = value as Partial<Connection<unknown>>
  return Array.isArray(nodes) && !!pageInfo && typeof pageInfo.hasNextPage === 'boolean'
}

/**
 * Walks one connection from its first page to its last, keeping each node once, where it first
 * appeared. A page of the wrong shape, a node with no identity, or a repeated or missing cursor while
 * GitHub says there's more all fail the walk: a dropped node would make a short list look complete.
 */
async function walk<T>(first: unknown, next: (after: string) => Promise<unknown>, identity: (node: T) => unknown): Promise<T[]> {
  const byId = new Map<string, T>()
  const cursors = new Set<string>()
  let current = first
  for (;;) {
    if (!isConnection(current)) throw malformed()
    for (const node of current.nodes) {
      const id = node && typeof node === 'object' ? identity(node as T) : undefined
      if (typeof id !== 'string' || !id) throw malformed()
      if (!byId.has(id)) byId.set(id, node as T)
    }
    const { hasNextPage, endCursor } = current.pageInfo
    if (!hasNextPage) return [...byId.values()]
    if (!endCursor || cursors.has(endCursor)) throw malformed()
    cursors.add(endCursor)
    current = await next(endCursor)
  }
}

type FirstPull = PullScalars & Record<keyof typeof PULL_CONNECTIONS, unknown> & {
  latestCommit?: { nodes?: Array<{ commit?: { statusCheckRollup?: { id: string; contexts: unknown } | null } }> }
}

/** Fetches one pull request's detail with every connection exhausted. Nothing is written. */
export async function fetchPullComposite(client: GitHubClient, token: string, repo: string, number: number): Promise<PullComposite> {
  const [owner, name] = repo.split('/')
  const first = await client.graphql<{ repository?: { pullRequest?: FirstPull | null } | null }>(token, FIRST_QUERY, { owner, repo: name, number })
  const pull = first?.repository?.pullRequest
  if (!pull) throw failure(404, 'pull_not_found')

  const nextPage = (ownerType: string, field: string, nodes: string, id: string) => async (after: string) =>
    (await client.graphql<{ node?: { page?: unknown } | null }>(token, continuationQuery(ownerType, field, nodes), { id, after }))?.node?.page
  const connection = <K extends keyof typeof PULL_CONNECTIONS>(key: K) => {
    const c = PULL_CONNECTIONS[key]
    return walk(pull[key], nextPage('PullRequest', c.field, c.nodes, pull.id), c.identity as (node: never) => unknown)
  }
  const rollup = pull.latestCommit?.nodes?.[0]?.commit?.statusCheckRollup
  const [labels, reviews, reviewRequests, comments, commits, threadPages, checks] = await Promise.all([
    connection('labels'),
    connection('reviews'),
    connection('reviewRequests'),
    connection('comments'),
    connection('commits'),
    connection('reviewThreads'),
    rollup ? walk<GqlContext>(rollup.contexts, nextPage('StatusCheckRollup', 'contexts', CONTEXT_NODES, rollup.id), (n) => n.id) : [],
  ])
  const threads: GqlThread[] = []
  for (const thread of threadPages as Array<GqlThreadFields & { comments: unknown }>) {
    const threadComments = await walk<GqlThreadComment>(thread.comments, nextPage('PullRequestReviewThread', 'comments', THREAD_COMMENT_NODES, thread.id), (n) => n.id)
    threads.push({ ...thread, comments: threadComments })
  }
  return {
    ...pull,
    labels: labels as GqlLabel[],
    reviews: reviews as GqlReview[],
    reviewRequests: reviewRequests as GqlReviewRequest[],
    comments: comments as GqlComment[],
    commits: commits as GqlCommit[],
    threads,
    checks,
  }
}
