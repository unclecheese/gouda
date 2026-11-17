import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export type StubPull = {
  number: number
  title: string
  state: 'open' | 'closed'
  draft?: boolean
  merged_at?: string | null
  head: string
  /** The branch it merges into. Defaults to main. */
  base?: string
  /** The head commit. Defaults to abc123. */
  sha?: string
  /** The head's repository, when it isn't the base repo (a fork). */
  headRepo?: string
  /** Its labels' names. */
  labels?: string[]
  /** Who it's assigned to, by login. */
  assignees?: string[]
  updated_at?: string
  /** Its author's login. Defaults to octocat. */
  author?: string
  reviewDecision?: string | null
  mergeStateStatus?: string | null
  /** Users asked to review, or teams by slug. */
  reviewRequests?: Array<{ login: string } | { team: string }>
  /** The head commit's checks rollup state, such as SUCCESS. */
  checks?: string | null
  /** Logins mentioned on it, for search. */
  mentions?: string[]
  /** Its reviews, oldest first, as its REST reviews list returns them. */
  reviews?: Array<{ login: string; state: string }>
}

type Actor = { login: string } | null

export type StubThread = {
  id: string
  isResolved: boolean
  path: string | null
  line: number | null
  originalLine?: number | null
  diffSide: string | null
  comments: Array<{ id: string; databaseId: number | null; author: Actor; bodyHTML: string | null; createdAt: string | null }>
}

export type StubContext =
  | { __typename: 'CheckRun'; id: string; name: string; status: string | null; conclusion: string | null; detailsUrl: string | null; checkSuite: { workflowRun: { databaseId: number | null } | null } | null }
  | { __typename: 'StatusContext'; id: string; context: string; state: string | null; targetUrl: string | null }

/** A pull request as GitHub's GraphQL API describes it, with every connection as a plain list. */
export type StubDetail = {
  id: string
  number: number
  title: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  /** The description as written, in Markdown. */
  body: string | null
  bodyHTML: string | null
  lastEditedAt: string | null
  headRefOid: string | null
  author: Actor
  baseRefName: string | null
  headRefName: string | null
  updatedAt: string | null
  mergeable: string | null
  mergeStateStatus: string | null
  reviewDecision: string | null
  autoMergeRequest: { mergeMethod: string } | null
  labels: Array<{ name: string; color: string | null }>
  reviews: Array<{ id: string; author: Actor; state: string; bodyHTML: string | null; submittedAt: string | null }>
  reviewRequests: Array<{ id: string; requestedReviewer: { login?: string; name?: string; slug?: string } | null }>
  comments: Array<{ id: string; author: Actor; bodyHTML: string | null; createdAt: string | null }>
  commits: Array<{ commit: { oid: string; messageHeadline: string; committedDate: string | null; author: { name: string | null; user: { login: string } | null } | null } }>
  reviewThreads: StubThread[]
  checks: StubContext[]
  /** Whether its head is in a fork. Defaults to false. */
  isCrossRepository?: boolean
}

/** A repository's merge settings as GitHub's GraphQL API describes them. */
export type StubRepoSettings = {
  mergeCommitAllowed: boolean
  squashMergeAllowed: boolean
  rebaseMergeAllowed: boolean
  autoMergeAllowed: boolean
  deleteBranchOnMerge: boolean
  viewerDefaultMergeMethod: 'MERGE' | 'SQUASH' | 'REBASE'
  defaultBranch: string
}

const DEFAULT_REPO_SETTINGS: StubRepoSettings = {
  mergeCommitAllowed: true,
  squashMergeAllowed: true,
  rebaseMergeAllowed: true,
  autoMergeAllowed: false,
  deleteBranchOnMerge: false,
  viewerDefaultMergeMethod: 'MERGE',
  defaultBranch: 'main',
}

export type StubFile = { filename: string; status: string; additions: number; deletions: number; sha: string | null; patch?: string }

export type StubJob = {
  id: number
  name: string
  status: string | null
  conclusion: string | null
  steps: Array<{ number: number; name: string; status: string | null; conclusion: string | null }>
}

export const stubDetail = (number: number, extra: Partial<StubDetail> = {}): StubDetail => ({
  id: `PR_${number}`,
  number,
  title: `Pull ${number}`,
  state: 'OPEN',
  isDraft: false,
  body: null,
  bodyHTML: null,
  lastEditedAt: null,
  headRefOid: 'abc123',
  author: { login: 'octocat' },
  baseRefName: 'main',
  headRefName: 'feature',
  updatedAt: '2026-10-01T00:00:00Z',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: null,
  autoMergeRequest: null,
  labels: [],
  reviews: [],
  reviewRequests: [],
  comments: [],
  commits: [],
  reviewThreads: [],
  checks: [],
  ...extra,
})

/** A pull as GitHub's REST API returns it. */
const rawPull = (repo: string, p: StubPull) => ({
  number: p.number,
  title: p.title,
  state: p.state,
  draft: p.draft ?? false,
  merged_at: p.merged_at ?? null,
  html_url: `https://github.com/${repo}/pull/${p.number}`,
  updated_at: p.updated_at ?? new Date().toISOString(),
  head: { ref: p.head, sha: p.sha ?? 'abc123', repo: { full_name: p.headRepo ?? repo } },
  base: { ref: p.base ?? 'main', repo: { full_name: repo } },
  user: { login: p.author ?? 'octocat' },
  requested_reviewers: (p.reviewRequests ?? []).flatMap((r) => ('login' in r ? [{ login: r.login }] : [])),
  labels: (p.labels ?? []).map((name) => ({ name })),
})

/** A pull as the GraphQL list and search queries return it. */
const pullNode = (repo: string, p: StubPull) => ({
  number: p.number,
  title: p.title,
  url: `https://github.com/${repo}/pull/${p.number}`,
  state: p.merged_at ? 'MERGED' : p.state === 'closed' ? 'CLOSED' : 'OPEN',
  isDraft: p.draft ?? false,
  updatedAt: p.updated_at ?? '2026-10-01T00:00:00Z',
  author: { login: p.author ?? 'octocat' },
  headRefName: p.head,
  baseRefName: p.base ?? 'main',
  headRefOid: p.sha ?? 'abc123',
  headRepository: { nameWithOwner: p.headRepo ?? repo },
  baseRepository: { nameWithOwner: repo },
  reviewDecision: p.reviewDecision ?? null,
  mergeStateStatus: p.mergeStateStatus ?? 'CLEAN',
  reviewRequests: { nodes: (p.reviewRequests ?? []).map((r) => ({ requestedReviewer: 'login' in r ? { login: r.login } : { slug: r.team } })) },
  commits: { nodes: [{ commit: { statusCheckRollup: p.checks ? { state: p.checks } : null } }] },
  labels: { nodes: (p.labels ?? []).map((name) => ({ name })) },
  assignees: { nodes: (p.assignees ?? []).map((login) => ({ login })) },
})

const stateOf = (p: StubPull) => (p.merged_at ? 'MERGED' : p.state === 'closed' ? 'CLOSED' : 'OPEN')

/** `skip` lets that many matching requests through first. */
type Failure = { path: string | RegExp; status: number; headers?: Record<string, string>; body?: unknown; skip?: number }

const CONNECTION_FIELDS = new Set(['labels', 'reviews', 'reviewRequests', 'comments', 'commits', 'reviewThreads'])

/** A stand-in for github.com and api.github.com, scripted per test. */
export async function stubGitHub() {
  const state = {
    tokenResponses: [] as Array<Record<string, unknown>>,
    validToken: 'gho_test',
    /** Who the token belongs to. */
    login: 'octocat',
    pulls: new Map<string, StubPull[]>(),
    /** Branch names by repo, for the base picker. */
    branches: new Map<string, string[]>(),
    failingRepos: new Set<string>(),
    /** Repos whose pull list query fails, as GitHub's does when a busy repo's takes too long, while the rest of their API answers. */
    failingLists: new Set<string>(),
    /** Pull detail by `owner/repo#number`. */
    details: new Map<string, StubDetail>(),
    files: new Map<string, StubFile[]>(),
    /** The `changed_files` a pull reports, for a list GitHub capped. */
    changedFiles: new Map<string, number>(),
    blobs: new Map<string, string>(),
    labels: new Map<string, Array<{ name: string; color: string }>>(),
    mentionable: new Map<string, string[]>(),
    /** People's names, by login, which mentionable users carry and a mention search also matches. */
    names: new Map<string, string>(),
    /** The slugs of octocat's teams, whose review requests search counts as octocat's. */
    myTeams: new Set<string>(),
    /** An org's teams, by org login. An owner with none set isn't an org. */
    teams: new Map<string, Array<{ slug: string; name: string }>>(),
    /** The repo each fork was forked from. */
    forks: new Map<string, string>(),
    /** Merge settings by repo, over the defaults: every method allowed, merge commits by default. */
    repoSettings: new Map<string, Partial<StubRepoSettings>>(),
    /** Branches deleted, as `owner/repo:branch`. */
    deletedRefs: new Set<string>(),
    jobs: new Map<number, StubJob[]>(),
    logs: new Map<number, string>(),
    pageSize: 100,
    /** GraphQL calls are answered with these `errors` while set. */
    graphqlErrors: null as string[] | null,
    /** One-shot failures, matched against the request path. */
    failures: [] as Failure[],
    /** Holds detail queries until it settles, for tests that need a refresh in flight. */
    hold: null as Promise<void> | null,
    /** Holds pull list queries until it settles, for tests that need a sync in flight. */
    holdLists: null as Promise<void> | null,
    requests: [] as Array<{ method: string; path: string; auth?: string; body: string }>,
  }
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'x-oauth-scopes': 'repo, read:org, read:user', ...headers })
    res.end(JSON.stringify(body))
  }
  let base = ''

  const page = <T>(list: T[], after: string | null) => {
    const start = after ? Number(after) : 0
    const end = start + state.pageSize
    return { pageInfo: { endCursor: String(end), hasNextPage: end < list.length }, nodes: list.slice(start, end) }
  }
  /** One page of `first` from offset cursor `after`, as a GraphQL connection. */
  const slice = <T>(list: T[], first: number, after: string | null) => {
    const start = after ? Number(after) : 0
    const end = start + first
    return { pageInfo: { endCursor: String(end), hasNextPage: end < list.length }, nodes: list.slice(start, end) }
  }
  /** Whether a pull meets every term of a search query, answered as octocat. */
  const meets = (p: StubPull, terms: string[]) => terms.every((term) => {
    if (term.startsWith('repo:') || term === 'is:pr') return true
    if (term === 'is:open') return p.state === 'open'
    if (term === 'is:closed') return p.state === 'closed'
    if (term === 'is:merged') return !!p.merged_at
    if (term === 'is:unmerged') return !p.merged_at
    if (term === 'author:@me') return (p.author ?? 'octocat') === 'octocat'
    if (term === '-author:@me') return (p.author ?? 'octocat') !== 'octocat'
    if (term === 'sort:updated-desc') return true
    if (term === 'review-requested:@me') return (p.reviewRequests ?? []).some((r) => ('login' in r ? r.login === 'octocat' : state.myTeams.has(r.team)))
    if (term === 'mentions:@me') return (p.mentions ?? []).includes('octocat')
    if (term === 'draft:true' || term === 'draft:false') return !!p.draft === (term === 'draft:true')
    if (term.startsWith('label:')) return (p.labels ?? []).includes(term.slice(6))
    if (term === 'no:assignee') return !p.assignees?.length
    return false
  })
  const repoSettings = (repo: string): StubRepoSettings => ({ ...DEFAULT_REPO_SETTINGS, ...state.repoSettings.get(repo) })
  const detailById = (id: string) => [...state.details.values()].find((d) => d.id === id)
  const threadById = (id: string) => {
    for (const detail of state.details.values()) for (const thread of detail.reviewThreads) if (thread.id === id) return thread
    return undefined
  }
  const threadNode = (thread: StubThread) => ({ ...thread, comments: page(thread.comments, null) })

  const graphql = async (res: ServerResponse, raw: string) => {
    const { query, variables } = JSON.parse(raw) as { query: string; variables: Record<string, any> }
    if (state.graphqlErrors) return send(res, 200, { data: null, errors: state.graphqlErrors.map((message) => ({ message })) })
    if (query.includes('viewerDefaultMergeMethod')) {
      const { defaultBranch, ...settings } = repoSettings(`${variables.owner}/${variables.repo}`)
      return send(res, 200, { data: { repository: { ...settings, defaultBranchRef: { name: defaultBranch } } } })
    }
    if (query.includes('isCrossRepository')) {
      const repo = `${variables.owner}/${variables.repo}`
      const { deleteBranchOnMerge, defaultBranch } = repoSettings(repo)
      const detail = state.details.get(`${repo}#${variables.number}`)
      const pullRequest = detail && {
        merged: detail.state === 'MERGED',
        headRefName: detail.headRefName,
        headRef: detail.headRefName && !state.deletedRefs.has(`${repo}:${detail.headRefName}`) ? { id: `REF_${detail.headRefName}` } : null,
        isCrossRepository: detail.isCrossRepository ?? false,
      }
      return send(res, 200, { data: { repository: { deleteBranchOnMerge, defaultBranchRef: { name: defaultBranch }, pullRequest: pullRequest ?? null } } })
    }
    if (query.includes('pullRequest(number')) {
      await state.hold
      const detail = state.details.get(`${variables.owner}/${variables.repo}#${variables.number}`)
      if (!detail) return send(res, 200, { data: { repository: { pullRequest: null } } })
      const { labels, reviews, reviewRequests, comments, commits, reviewThreads, checks, ...scalars } = detail
      const threads = page(reviewThreads, null)
      return send(res, 200, {
        data: {
          repository: {
            pullRequest: {
              ...scalars,
              labels: page(labels, null),
              reviews: page(reviews, null),
              reviewRequests: page(reviewRequests, null),
              comments: page(comments, null),
              commits: page(commits, null),
              reviewThreads: { ...threads, nodes: threads.nodes.map(threadNode) },
              latestCommit: { nodes: [{ commit: { statusCheckRollup: checks.length ? { id: `ROLLUP_${detail.id}`, contexts: page(checks, null) } : null } }] },
            },
          },
        },
      })
    }
    if (query.startsWith('query OpenPulls') || query.startsWith('query PullsDone')) {
      await state.holdLists
      const repo = `${variables.owner}/${variables.repo}`
      if (state.failingRepos.has(repo) || state.failingLists.has(repo)) return send(res, 502, { message: 'Bad gateway' })
      const wanted = query.startsWith('query OpenPulls') ? ['OPEN'] : ['CLOSED', 'MERGED']
      const first = variables.first ?? Number(/first: (\d+)/.exec(query)![1])
      const { pageInfo, nodes } = slice((state.pulls.get(repo) ?? []).filter((p) => wanted.includes(stateOf(p))), first, variables.after ?? null)
      return send(res, 200, { data: { repository: { pullRequests: { pageInfo, nodes: nodes.map((p) => pullNode(repo, p)) } } } })
    }
    if (query.startsWith('query PullPage')) {
      const repo = `${variables.owner}/${variables.repo}`
      const pulls = (state.pulls.get(repo) ?? []).filter((p) => (variables.states as string[]).includes(stateOf(p)))
      const { pageInfo, nodes } = slice(pulls, variables.first, variables.after ?? null)
      return send(res, 200, { data: { repository: { pullRequests: { pageInfo, nodes: nodes.map((p) => pullNode(repo, p)) } } } })
    }
    if (query.startsWith('query PullSearch')) {
      const terms = String(variables.q).split(/\s+/).filter(Boolean)
      const repo = terms.find((t) => t.startsWith('repo:'))?.slice(5) ?? ''
      const found = (state.pulls.get(repo) ?? []).filter((p) => meets(p, terms))
      const { pageInfo, nodes } = slice(found, variables.first, variables.after ?? null)
      return send(res, 200, { data: { search: { pageInfo, nodes: nodes.map((p) => pullNode(repo, p)) } } })
    }
    if (query.includes('mentionableUsers')) {
      const wanted = typeof variables.query === 'string' ? variables.query.toLowerCase() : ''
      const logins = (state.mentionable.get(`${variables.owner}/${variables.repo}`) ?? [])
        .filter((login) => `${login} ${state.names.get(login) ?? ''}`.toLowerCase().includes(wanted))
        .slice(0, variables.first ?? 100)
      return send(res, 200, { data: { repository: { mentionableUsers: { nodes: logins.map((login) => ({ login, name: state.names.get(login) ?? null })) } } } })
    }
    if (query.startsWith('query Page')) {
      const field = /page: (\w+)\(/.exec(query)![1]!
      const { id, after } = variables as { id: string; after: string }
      if (id.startsWith('ROLLUP_')) return send(res, 200, { data: { node: { page: page(detailById(id.slice(7))!.checks, after) } } })
      const thread = threadById(id)
      if (thread) return send(res, 200, { data: { node: { page: page(thread.comments, after) } } })
      const detail = detailById(id)!
      if (!CONNECTION_FIELDS.has(field)) return send(res, 400, { message: `Unknown field ${field}` })
      const result = page(detail[field as 'labels'] as unknown[], after)
      if (field === 'reviewThreads') result.nodes = (result.nodes as StubThread[]).map(threadNode)
      return send(res, 200, { data: { node: { page: result } } })
    }
    if (query.startsWith('mutation')) {
      const target = detailById(variables.id)
      if (target && query.includes('enablePullRequestAutoMerge')) target.autoMergeRequest = { mergeMethod: variables.m }
      if (target && query.includes('disablePullRequestAutoMerge')) target.autoMergeRequest = null
      if (target && query.includes('convertPullRequestToDraft')) target.isDraft = true
      if (target && query.includes('markPullRequestReadyForReview')) target.isDraft = false
      const thread = threadById(variables.id)
      if (thread) thread.isResolved = !query.includes('unresolveReviewThread')
      return send(res, 200, { data: {} })
    }
    send(res, 400, { message: 'Unknown query' })
  }

  const handle = async (req: IncomingMessage, res: ServerResponse, body: string) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    const method = req.method ?? 'GET'
    state.requests.push({ method, path: url.pathname + url.search, auth: req.headers.authorization, body })
    if (url.pathname === '/login/device/code') {
      return send(res, 200, { device_code: 'dev-123', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 })
    }
    if (url.pathname === '/login/oauth/access_token') {
      return send(res, 200, state.tokenResponses.shift() ?? { error: 'authorization_pending' })
    }
    if (url.pathname.startsWith('/signed-logs/')) {
      if (req.headers.authorization) return send(res, 400, { message: 'Token forwarded to blob storage' })
      res.writeHead(200, { 'content-type': 'text/plain' })
      return void res.end(state.logs.get(Number(url.pathname.split('/').pop())) ?? '')
    }
    if (req.headers.authorization !== `Bearer ${state.validToken}`) return send(res, 401, { message: 'Bad credentials' })
    const failure = state.failures.findIndex((f) => (typeof f.path === 'string' ? url.pathname === f.path : f.path.test(url.pathname)))
    if (failure >= 0 && state.failures[failure]!.skip) state.failures[failure]!.skip! -= 1
    else if (failure >= 0) {
      const f = state.failures.splice(failure, 1)[0]!
      return send(res, f.status, f.body ?? { message: 'Stub failure' }, f.headers)
    }
    if (url.pathname === '/user') return send(res, 200, { login: state.login, avatar_url: `https://avatars/${state.login}.png` })
    if (url.pathname === '/graphql') return graphql(res, body)
    const json = () => (body ? JSON.parse(body) : {})
    const org = /^\/orgs\/([^/]+)\/teams$/.exec(url.pathname)
    if (org) {
      const teams = state.teams.get(org[1]!)
      return teams ? send(res, 200, teams) : send(res, 404, { message: 'Not Found' })
    }

    const repoPath = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname)
    if (!repoPath) return send(res, 404, { message: 'Not Found' })
    const repo = repoPath[1]!
    const rest = repoPath[2] ?? ''
    const detailOf = (n: string) => state.details.get(`${repo}#${n}`)
    let m: RegExpExecArray | null

    if (rest === '' && method === 'GET') {
      const parent = state.forks.get(repo)
      return send(res, 200, { full_name: repo, fork: parent != null, ...(parent ? { parent: { full_name: parent } } : {}) })
    }
    if (rest === '/pulls' && method === 'GET') {
      if (state.failingRepos.has(repo)) return send(res, 502, { message: 'Bad gateway' })
      const wantState = url.searchParams.get('state') ?? 'open'
      const wantHead = url.searchParams.get('head')
      const list = (state.pulls.get(repo) ?? []).filter((p) =>
        (wantState === 'all' || p.state === wantState) && (!wantHead || wantHead === `${(p.headRepo ?? repo).split('/')[0]}:${p.head}`))
      return send(res, 200, list.map((p) => rawPull(repo, p)))
    }
    if (rest === '/pulls' && method === 'POST') {
      const { head: wanted, base: into, title, draft } = json() as { head: string; base: string; title: string; draft?: boolean }
      const [owner, head] = wanted.includes(':') ? wanted.split(':') as [string, string] : [repo.split('/')[0]!, wanted]
      const headRepo = owner === repo.split('/')[0] ? undefined : `${owner}/${repo.split('/')[1]}`
      const list = state.pulls.get(repo) ?? []
      if (list.some((p) => p.state === 'open' && p.head === head && p.headRepo === headRepo)) {
        const message = `A pull request already exists for ${owner}:${head}.`
        return send(res, 422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message }] })
      }
      const number = Math.max(0, ...list.map((p) => p.number)) + 1
      const pull: StubPull = { number, title, state: 'open', draft: draft ?? false, head, ...(headRepo ? { headRepo } : {}), base: into, updated_at: '2026-10-09T00:00:00Z' }
      state.pulls.set(repo, [...list, pull])
      state.details.set(`${repo}#${number}`, stubDetail(number, { title, isDraft: pull.draft, headRefName: head, baseRefName: into }))
      return send(res, 201, rawPull(repo, pull))
    }
    if (rest === '/branches') return send(res, 200, (state.branches.get(repo) ?? ['main']).map((name) => ({ name, commit: { sha: 'abc123' }, protected: false })))
    if ((m = /^\/pulls\/(\d+)\/merge$/.exec(rest)) && method === 'PUT') {
      const detail = detailOf(m[1]!)
      const { sha } = json() as { sha?: string }
      if (detail && sha && sha !== detail.headRefOid) return send(res, 409, { message: 'Head branch was modified. Review and try the merge again.' })
      if (detail) detail.state = 'MERGED'
      return send(res, 200, { merged: true, message: 'Pull Request successfully merged' })
    }
    if ((m = /^\/pulls\/(\d+)\/update-branch$/.exec(rest)) && method === 'PUT') {
      const detail = detailOf(m[1]!)
      const { expected_head_sha: expected } = json() as { expected_head_sha?: string }
      if (detail && expected && expected !== detail.headRefOid) return send(res, 422, { message: "expected_head_sha didn't match the current head ref." })
      return send(res, 202, { message: 'Updating pull request branch.' })
    }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === 'DELETE') {
      const ref = `${repo}:${decodeURIComponent(m[1]!)}`
      if (state.deletedRefs.has(ref)) return send(res, 422, { message: 'Reference does not exist' })
      state.deletedRefs.add(ref)
      res.writeHead(204)
      return void res.end()
    }
    if ((m = /^\/pulls\/(\d+)$/.exec(rest))) {
      const detail = detailOf(m[1]!)
      if (method === 'PATCH' && detail) {
        const patch = json() as { state?: string; title?: string; body?: string }
        if (patch.state) detail.state = patch.state === 'closed' ? 'CLOSED' : 'OPEN'
        if (patch.title != null) detail.title = patch.title
        if (patch.body != null) {
          detail.body = patch.body
          detail.bodyHTML = patch.body ? `<p>${patch.body}</p>` : null
        }
      }
      const number = Number(m[1])
      const pull = state.pulls.get(repo)?.find((p) => p.number === number)
      const changed = state.changedFiles.get(`${repo}#${number}`)
      if (method === 'GET' && !pull && !detail && changed == null) return send(res, 404, { message: 'Not Found' })
      const text = detail ? { title: detail.title, body: detail.body, body_html: detail.bodyHTML } : {}
      return send(res, 200, { ...(pull ? rawPull(repo, pull) : {}), number, ...text, changed_files: changed ?? 0 })
    }
    if ((m = /^\/pulls\/(\d+)\/files$/.exec(rest))) {
      const all = state.files.get(`${repo}#${m[1]}`) ?? []
      const per = Number(url.searchParams.get('per_page') ?? 30)
      const pageNo = Number(url.searchParams.get('page') ?? 1)
      const more = pageNo * per < all.length
      return send(res, 200, all.slice((pageNo - 1) * per, pageNo * per), more ? { link: `<${base}/repos/${repo}${rest}?page=${pageNo + 1}>; rel="next"` } : {})
    }
    if ((m = /^\/git\/blobs\/(\w+)$/.exec(rest))) {
      const text = state.blobs.get(m[1]!)
      if (text == null) return send(res, 404, { message: 'Not Found' })
      return send(res, 200, { sha: m[1], encoding: 'base64', content: Buffer.from(text).toString('base64') })
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest)) && method === 'POST') {
      const detail = detailOf(m[1]!)
      const text = String(json().body)
      const comment = { id: `IC_${(detail?.comments.length ?? 0) + 1}`, author: { login: 'octocat' }, bodyHTML: `<p>${text}</p>`, createdAt: '2026-10-05T00:00:00Z' }
      detail?.comments.push(comment)
      return send(res, 201, { node_id: comment.id, user: { login: 'octocat' }, body: text, body_html: comment.bodyHTML, created_at: comment.createdAt })
    }
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(rest)) && method === 'POST') {
      const detail = detailOf(m[1]!)!
      for (const name of json().labels as string[]) {
        const known = state.labels.get(repo)?.find((l) => l.name === name)
        if (!detail.labels.some((l) => l.name === name)) detail.labels.push({ name, color: known?.color ?? 'ededed' })
      }
      return send(res, 200, detail.labels)
    }
    if ((m = /^\/issues\/(\d+)\/labels\/(.+)$/.exec(rest)) && method === 'DELETE') {
      const detail = detailOf(m[1]!)!
      const name = decodeURIComponent(m[2]!)
      detail.labels = detail.labels.filter((l) => l.name !== name)
      return send(res, 200, detail.labels)
    }
    if (rest === '/labels') return send(res, 200, state.labels.get(repo) ?? [])
    if ((m = /^\/pulls\/(\d+)\/requested_reviewers$/.exec(rest))) {
      const detail = detailOf(m[1]!)!
      const { reviewers: logins = [], team_reviewers: slugs = [] } = json() as { reviewers?: string[]; team_reviewers?: string[] }
      const known = state.teams.get(repo.split('/')[0]!) ?? []
      if (method === 'POST') {
        for (const login of logins) detail.reviewRequests.push({ id: `RR_${login}`, requestedReviewer: { login } })
        for (const slug of slugs) detail.reviewRequests.push({ id: `RT_${slug}`, requestedReviewer: { slug, name: known.find((t) => t.slug === slug)?.name ?? slug } })
      } else {
        detail.reviewRequests = detail.reviewRequests.filter((r) => !logins.includes(r.requestedReviewer?.login ?? '') && !slugs.includes(r.requestedReviewer?.slug ?? ''))
      }
      const requested = detail.reviewRequests.map((r) => r.requestedReviewer)
      return send(res, method === 'POST' ? 201 : 200, {
        requested_reviewers: requested.filter((r) => r?.login).map((r) => ({ login: r!.login })),
        requested_teams: requested.filter((r) => r?.slug).map((r) => ({ slug: r!.slug, name: r!.name })),
      })
    }
    if ((m = /^\/pulls\/(\d+)\/reviews$/.exec(rest)) && method === 'GET') {
      const reviews = state.pulls.get(repo)?.find((p) => p.number === Number(m![1]))?.reviews ?? []
      const per = Number(url.searchParams.get('per_page') ?? 30)
      const start = (Number(url.searchParams.get('page') ?? 1) - 1) * per
      return send(res, 200, reviews.slice(start, start + per).map((r) => ({ user: { login: r.login }, state: r.state })))
    }
    if ((m = /^\/pulls\/(\d+)\/reviews$/.exec(rest)) && method === 'POST') {
      const detail = detailOf(m[1]!)
      const { event, body: text, comments = [] } = json() as { event: string; body: string; comments?: Array<{ path: string; line: number; side: string; body: string }> }
      const word = event === 'APPROVE' ? 'APPROVED' : event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED'
      detail?.reviews.push({ id: `R_${detail.reviews.length + 1}`, author: { login: 'octocat' }, state: word, bodyHTML: text ? `<p>${text}</p>` : '', submittedAt: '2026-10-05T00:00:00Z' })
      for (const c of comments) {
        const n = (detail?.reviewThreads.length ?? 0) + 1
        detail?.reviewThreads.push({ id: `T_review${n}`, isResolved: false, path: c.path, line: c.line, diffSide: c.side, comments: [{ id: `TC_review${n}`, databaseId: 8000 + n, author: { login: 'octocat' }, bodyHTML: `<p>${c.body}</p>`, createdAt: '2026-10-05T00:00:00Z' }] })
      }
      return send(res, 200, { id: 1, state: word })
    }
    if ((m = /^\/pulls\/(\d+)\/comments$/.exec(rest)) && method === 'POST') {
      const detail = detailOf(m[1]!)
      const { body: text, path, line, side } = json() as { body: string; path: string; line: number; side: string }
      const n = (detail?.reviewThreads.length ?? 0) + 1
      detail?.reviewThreads.push({ id: `T_new${n}`, isResolved: false, path, line, diffSide: side, comments: [{ id: `TC_new${n}`, databaseId: 9000 + n, author: { login: 'octocat' }, bodyHTML: `<p>${text}</p>`, createdAt: '2026-10-05T00:00:00Z' }] })
      return send(res, 201, { id: 9000 + n })
    }
    if ((m = /^\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(rest)) && method === 'POST') {
      const id = Number(m[2])
      const thread = detailOf(m[1]!)?.reviewThreads.find((t) => t.comments.some((c) => c.databaseId === id))
      thread?.comments.push({ id: `TC_reply${thread.comments.length}`, databaseId: 9500 + thread.comments.length, author: { login: 'octocat' }, bodyHTML: `<p>${json().body}</p>`, createdAt: '2026-10-05T00:00:00Z' })
      return send(res, 201, { id: 9500 })
    }
    if ((m = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest))) return send(res, 200, { total_count: 1, jobs: state.jobs.get(Number(m[1])) ?? [] })
    if ((m = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(rest)) && method === 'POST') return send(res, 201, {})
    if ((m = /^\/actions\/jobs\/(\d+)\/logs$/.exec(rest))) {
      res.writeHead(302, { location: `${base}/signed-logs/${m[1]}` })
      return void res.end()
    }
    send(res, 404, { message: 'Not Found' })
  }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => void handle(req, res, body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    ...state,
    state,
    base,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
