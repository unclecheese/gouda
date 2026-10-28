import type { Worktree } from '@gouda/protocol/domain.ts'
import type { Database } from '@gouda/server/db.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { badRequest, HttpError } from '@gouda/server/http.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { VIEW_QUERY_MAX, type ListedPull, type PullListFilter, type PullListPage, type PullListState, type PullsChanged, type ReviewRequested } from '../contract.ts'
import { ownerAndName, type GitHubClient, type RepoPull } from './client.ts'
import { ownPull, repoPullRef } from './pr-sync.ts'
import { STALE_AFTER_MS } from './pulls.ts'

const PAGE_SIZE = 25
const OPEN_LIMIT = 100
/** Open pull requests are read this many at a time, since GitHub gives up on a query after ten seconds and each one's merge state is slow to work out. */
const OPEN_PAGE = 25

/**
 * A listed pull as the mirror holds it, before the project's worktrees and the other open pulls are read into it.
 * `fork` is whether its head is outside the repo itself; the page clears it for a head on one of the project's remotes.
 */
type MirroredPull = Omit<ListedPull, 'stackedOn' | 'worktreeId'> & { headRepo?: string | null }

type PullNode = {
  number?: number
  title: string
  url: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  updatedAt: string
  author: { login: string } | null
  headRefName: string
  baseRefName: string
  headRefOid: string | null
  headRepository: { nameWithOwner: string } | null
  baseRepository: { nameWithOwner: string } | null
  reviewDecision: string | null
  mergeStateStatus: string | null
  reviewRequests: { nodes: Array<{ requestedReviewer: { login?: string; slug?: string } | null } | null> }
  commits: { nodes: Array<{ commit: { statusCheckRollup: { state: string } | null } } | null> }
  labels?: { nodes: Array<{ name: string } | null> } | null
  assignees?: { nodes: Array<{ login: string } | null> } | null
}
/** A closed or merged pull as linking reads it, without what only the list shows. */
type LinkedNode = Omit<PullNode, 'reviewDecision' | 'mergeStateStatus' | 'commits' | 'assignees'>
type Connection = { pageInfo: { endCursor: string | null; hasNextPage: boolean }; nodes: Array<PullNode | null> }

const LINKED_FIELDS = `number title url state isDraft updatedAt author { login } headRefName baseRefName headRefOid
  headRepository { nameWithOwner } baseRepository { nameWithOwner }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
  labels(first: 20) { nodes { name } }`
const PULL_FIELDS = `fragment Listed on PullRequest {
  ${LINKED_FIELDS} reviewDecision mergeStateStatus assignees(first: 10) { nodes { login } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`
const OPEN_QUERY = `query OpenPulls($owner: String!, $repo: String!, $first: Int!, $after: String) { repository(owner: $owner, name: $repo) {
  pullRequests(states: OPEN, first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) { pageInfo { endCursor hasNextPage } nodes { ...Listed } }
} }
${PULL_FIELDS}`
const DONE_QUERY = `query PullsDone($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) {
  pullRequests(states: [CLOSED, MERGED], first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${LINKED_FIELDS} } }
} }`
const PAGE_QUERY = `query PullPage($owner: String!, $repo: String!, $states: [PullRequestState!], $first: Int!, $after: String) { repository(owner: $owner, name: $repo) {
  pullRequests(states: $states, first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) { pageInfo { endCursor hasNextPage } nodes { ...Listed } }
} }
${PULL_FIELDS}`
const SEARCH_QUERY = `query PullSearch($q: String!, $first: Int!, $after: String) {
  search(query: $q, type: ISSUE, first: $first, after: $after) { pageInfo { endCursor hasNextPage } nodes { ...Listed } }
}
${PULL_FIELDS}`

const STATE_TERMS: Record<PullListState, string> = { open: 'is:open', closed: 'is:closed is:unmerged', merged: 'is:merged' }
const FILTER_TERMS: Record<Exclude<PullListFilter, 'all'>, string> = { mine: 'author:@me', others: '-author:@me sort:updated-desc', review: 'review-requested:@me', mentioned: 'mentions:@me' }

const stateOf = (node: Pick<PullNode, 'state'>): PullListState => (node.state === 'MERGED' ? 'merged' : node.state === 'CLOSED' ? 'closed' : 'open')

/** A listed pull as linking reads it. */
const repoPull = (node: LinkedNode): RepoPull => ({
  number: node.number!,
  title: node.title,
  url: node.url,
  state: node.isDraft && stateOf(node) === 'open' ? 'draft' : stateOf(node),
  headBranch: node.headRefName,
  updatedAt: Date.parse(node.updatedAt) || 0,
  headRepo: node.headRepository?.nameWithOwner ?? null,
  baseRepo: node.baseRepository?.nameWithOwner ?? '',
  baseBranch: node.baseRefName,
  headSha: node.headRefOid,
  author: node.author?.login ?? null,
  requested: node.reviewRequests.nodes.flatMap((r) => (r?.requestedReviewer?.login ? [r.requestedReviewer.login] : [])),
  labels: (node.labels?.nodes ?? []).flatMap((label) => (label ? [label.name] : [])),
})

const listed = (repo: string, node: PullNode): MirroredPull => {
  const requested = node.reviewRequests.nodes.map((r) => r?.requestedReviewer)
  return {
    number: node.number!,
    title: node.title,
    url: node.url,
    state: stateOf(node),
    draft: node.isDraft,
    author: node.author?.login ?? null,
    assignees: (node.assignees?.nodes ?? []).flatMap((assignee) => (assignee ? [assignee.login] : [])),
    headRef: node.headRefName,
    baseRef: node.baseRefName,
    fork: !ownPull(repoPull(node), repo),
    headRepo: node.headRepository?.nameWithOwner ?? null,
    updatedAt: Date.parse(node.updatedAt) || 0,
    reviewDecision: node.reviewDecision ?? null,
    mergeStateStatus: node.mergeStateStatus ?? null,
    checks: node.commits.nodes.at(-1)?.commit.statusCheckRollup?.state ?? null,
    reviewRequests: requested.flatMap((r) => (r?.login ? [r.login] : [])),
    teamReviewRequests: requested.flatMap((r) => (r?.slug ? [r.slug] : [])),
  }
}

const pullsOf = <T extends LinkedNode>(nodes: Array<T | null>) => nodes.filter((n): n is T => n?.number != null)

/** `terms` are a view's GitHub search terms, which only the filter `all` takes. */
export type ListQuery = { state: PullListState; filter: PullListFilter; page: number; terms?: string }

/** Search terms with any that would reach past the project's repo left out, since the tab's repo and state scope them. */
const withinRepo = (terms: string) => terms.replace(/(^|\s)-?(repo|org|user):\S+/gi, ' ').replace(/\s+/g, ' ').trim()

/** The list a route asks for, from `?state=&filter=&page=&q=`, open and all on the first page unless named. */
export function listQuery(query: (name: string) => string | undefined): ListQuery {
  const state = query('state') || 'open'
  const filter = query('filter') || 'all'
  const page = Number(query('page') || 1)
  const terms = withinRepo(query('q') ?? '')
  if (state !== 'open' && state !== 'closed' && state !== 'merged') throw badRequest('bad_state', 'State is open, closed or merged.')
  if (filter !== 'all' && !Object.hasOwn(FILTER_TERMS, filter)) throw badRequest('bad_filter', 'Filter is all, mine, others, review or mentioned.')
  if (!Number.isInteger(page) || page < 1) throw badRequest('bad_page', 'Page is a whole number from 1.')
  if (terms && filter !== 'all') throw badRequest('bad_filter', 'Search terms go with the filter all.')
  if (terms.length > VIEW_QUERY_MAX) throw badRequest('bad_query', `Search terms run to ${VIEW_QUERY_MAX} characters at most.`)
  return { state, filter: filter as PullListFilter, page, ...(terms ? { terms } : {}) }
}

export type PullListDeps = { client: GitHubClient; db: Database; events: EventBus; token(): Promise<string>; login(): string | null; now(): number }

/**
 * Each repo's pull requests, as the PR list shows them. Open ones come from one GraphQL query, mirrored per
 * repo and served until stale (45s), then revalidated behind the answer; the same query feeds linking, so
 * the sync pays for it once. Closed and merged ones load page by page and aren't kept. Mine and user
 * review requests filter the open mirror; team review requests and mentions need GitHub's search, which is
 * rate-limited apart, so it's read only when the list is.
 */
export class PullLists {
  readonly #deps: PullListDeps
  readonly #inFlight = new Map<string, Promise<RepoPull[]>>()
  /** The cursor each page starts after, by repo, list and page. */
  readonly #cursors = new Map<string, string>()
  /** Why each repo's open pull requests couldn't be read again, until they are. */
  readonly #failures = new Map<string, { error: string; code: string | null }>()

  constructor(deps: PullListDeps) {
    this.#deps = deps
  }

  /**
   * Reads the repo's open pull requests into the mirror, a page at a time, announcing `github:pulls` when they
   * changed or the read starts or stops failing, and `github:review-requested` for each that newly asks the
   * signed-in user's review, and returns them with the most recently closed and merged, for linking. Concurrent
   * calls share one read. A repo's first read announces no review requests, since there's nothing to tell new ones from.
   */
  refresh(repo: string): Promise<RepoPull[]> {
    const key = repo.toLowerCase()
    const running = this.#inFlight.get(key)
    if (running) return running
    const task = (async () => {
      try {
        const [{ open, after }, done] = await Promise.all([
          this.#readOpen(repo),
          this.#graphql<{ repository: { pullRequests: { nodes: Array<LinkedNode | null> } } | null }>(DONE_QUERY, repo, {}),
        ])
        const before = this.#held(key)
        const recovered = this.#failures.delete(key)
        if (this.#write(key, open.map((node) => listed(key, node)), after) || recovered) this.#deps.events.publish('github:pulls', { repo: key } satisfies PullsChanged)
        if (before) this.#announceRequests(key, before.pulls, open)
        return [...open, ...pullsOf(done.repository?.pullRequests.nodes ?? [])].map(repoPull)
      } catch (error) {
        const failing = this.#failures.has(key)
        this.#failures.set(key, { error: messageOf(error), code: error instanceof HttpError ? error.code : null })
        if (!failing) this.#deps.events.publish('github:pulls', { repo: key } satisfies PullsChanged)
        throw error
      } finally {
        this.#inFlight.delete(key)
      }
    })()
    this.#inFlight.set(key, task)
    return task
  }

  /**
   * One page of the repo's pull requests, with each one's worktree among `worktrees` and the open pull it's stacked on.
   * A pull from one of the `own` repos, the project's remotes' GitHub repos, isn't a fork.
   */
  async page(repo: string, worktrees: Worktree[], own: ReadonlyMap<string, string>, { state, filter, page, terms }: ListQuery): Promise<PullListPage> {
    const key = repo.toLowerCase()
    const found = terms ? await this.#paged(repo, state, filter, page, terms) : state === 'open' ? await this.#open(repo, filter, page) : await this.#paged(repo, state, filter, page)
    const heads = new Map((this.#held(key)?.pulls ?? []).filter((p) => !p.fork).map((p) => [p.headRef, p.number]))
    const linked = new Map(worktrees.filter((w) => w.archivedAt == null && w.prNumber != null).map((w) => [w.prNumber!, w.id]))
    const failure = state === 'open' && !terms ? this.#failures.get(key) : undefined
    const fetchedAt = failure ? this.#fetchedAt(key) : undefined
    return {
      more: found.more,
      stale: failure && fetchedAt != null ? { fetchedAt, ...failure } : null,
      pulls: found.pulls.map(({ headRepo, ...pull }) => {
        const under = heads.get(pull.baseRef)
        const fork = pull.fork && !(headRepo && own.has(headRepo.toLowerCase()))
        return { ...pull, fork, stackedOn: under != null && under !== pull.number ? under : null, worktreeId: linked.get(pull.number) ?? null }
      }),
    }
  }

  /** The first hundred open pull requests, read a page at a time, and the cursor the rest start after when there are more. */
  async #readOpen(repo: string): Promise<{ open: PullNode[]; after: string | null }> {
    const open: PullNode[] = []
    let after: string | null = null
    do {
      const data: { repository: { pullRequests: Connection } | null } = await this.#graphql(OPEN_QUERY, repo, { first: OPEN_PAGE, after })
      const connection = data.repository?.pullRequests
      open.push(...pullsOf(connection?.nodes ?? []))
      after = connection?.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null
    } while (after && open.length < OPEN_LIMIT)
    return { open, after }
  }

  #announceRequests(repo: string, before: MirroredPull[], open: PullNode[]): void {
    const login = this.#deps.login()?.toLowerCase()
    if (!login) return
    const asks = (logins: string[]) => logins.some((each) => each.toLowerCase() === login)
    const asked = new Set(before.filter((pull) => asks(pull.reviewRequests)).map((pull) => pull.number))
    for (const node of open) {
      const pull = repoPull(node)
      if (!asks(pull.requested) || asked.has(pull.number)) continue
      this.#deps.events.publish('github:review-requested', { repo, pr: repoPullRef(pull), fork: !ownPull(pull, repo) } satisfies ReviewRequested)
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.#inFlight.values())
  }

  /**
   * An open page. The mirror holds the first hundred; past them, all pages on from where the mirror stops, and mine
   * is searched for page by page. Others is only ever what's mirrored.
   */
  async #open(repo: string, filter: PullListFilter, page: number): Promise<{ pulls: MirroredPull[]; more: boolean }> {
    const key = repo.toLowerCase()
    const fetchedAt = this.#fetchedAt(key)
    let held = fetchedAt != null ? this.#held(key) : null
    if (!held) {
      await this.refresh(repo)
      held = this.#held(key)
    } else if (this.#deps.now() - fetchedAt! > STALE_AFTER_MS) this.refresh(repo).catch(() => {})
    const { pulls, after } = held ?? { pulls: [], after: null }
    const login = this.#deps.login()
    if (filter === 'all' && page === 1) return { pulls, more: after != null }
    if (filter === 'all') {
      if (!after) return { pulls: [], more: false }
      this.#cursors.set(`${key}|open|all#2`, after)
      return this.#paged(repo, 'open', filter, page)
    }
    if (filter === 'mine') return after ? this.#paged(repo, 'open', filter, page) : { pulls: pulls.filter((p) => p.author === login), more: false }
    if (filter === 'others') return { pulls: page === 1 ? pulls.filter((p) => p.author !== login) : [], more: false }
    const searched = (await this.#search(repo, 'open', FILTER_TERMS[filter], null, OPEN_LIMIT)).pulls
    const hits = new Set(searched.map((p) => p.number))
    const kept = pulls.filter((p) => hits.has(p.number) || (filter === 'review' && login != null && p.reviewRequests.includes(login)))
    const known = new Set(pulls.map((p) => p.number))
    return { pulls: [...kept, ...searched.filter((p) => !known.has(p.number))], more: false }
  }

  /** A page past what's mirrored, or of a view's search, walking from the last page whose cursor is known. */
  async #paged(repo: string, state: PullListState, filter: PullListFilter, page: number, terms?: string): Promise<{ pulls: MirroredPull[]; more: boolean }> {
    const list = `${repo.toLowerCase()}|${state}|${filter}${terms ? `|${terms}` : ''}`
    let at = page
    while (at > 1 && !this.#cursors.has(`${list}#${at}`)) at--
    let after = at > 1 ? this.#cursors.get(`${list}#${at}`)! : null
    for (;;) {
      const got = terms
        ? await this.#search(repo, state, terms, after, PAGE_SIZE)
        : filter === 'all'
          ? await this.#byState(repo, state, after)
          : await this.#search(repo, state, FILTER_TERMS[filter], after, PAGE_SIZE)
      if (got.cursor) this.#cursors.set(`${list}#${at + 1}`, got.cursor)
      if (at === page) return { pulls: got.pulls, more: got.more }
      if (!got.more || !got.cursor) return { pulls: [], more: false }
      after = got.cursor
      at++
    }
  }

  async #byState(repo: string, state: PullListState, after: string | null) {
    const data = await this.#graphql<{ repository: { pullRequests: Connection } | null }>(PAGE_QUERY, repo, { states: [state.toUpperCase()], first: PAGE_SIZE, after })
    return this.#connection(repo, data.repository?.pullRequests)
  }

  async #search(repo: string, state: PullListState, terms: string, after: string | null, first: number) {
    const q = `repo:${repo} is:pr ${STATE_TERMS[state]} ${terms}`
    const data = await this.#deps.client.graphql<{ search: Connection }>(await this.#deps.token(), SEARCH_QUERY, { q, first, after })
    return this.#connection(repo, data.search)
  }

  #connection(repo: string, connection: Connection | undefined) {
    const key = repo.toLowerCase()
    return {
      pulls: pullsOf(connection?.nodes ?? []).map((node) => listed(key, node)),
      more: connection?.pageInfo.hasNextPage ?? false,
      cursor: connection?.pageInfo.endCursor ?? null,
    }
  }

  async #graphql<T>(query: string, repo: string, variables: Record<string, unknown>): Promise<T> {
    return this.#deps.client.graphql<T>(await this.#deps.token(), query, { ...ownerAndName(repo), ...variables })
  }

  #fetchedAt(key: string): number | undefined {
    return this.#deps.db.get<{ fetched_at: number }>('SELECT fetched_at FROM sync_state WHERE resource = ?', resource(key))?.fetched_at
  }

  /** The repo's open pull requests in its own branches, as last listed, by their head branch. */
  openByHead(repo: string): Map<string, { number: number; title: string; baseRef: string }> {
    const pulls = (this.#held(repo.toLowerCase())?.pulls ?? []).filter((pull) => !pull.fork)
    return new Map(pulls.map((pull) => [pull.headRef, { number: pull.number, title: pull.title, baseRef: pull.baseRef }]))
  }

  /** The repo's mirrored open pulls, and the cursor the rest start after when there are more. */
  #held(key: string): { pulls: MirroredPull[]; after: string | null } | null {
    const row = this.#deps.db.get<{ pulls: string; open_after: string | null }>('SELECT pulls, open_after FROM pr_list WHERE repo = ?', key)
    if (!row) return null
    // A pull mirrored without its assignees reads as having none until the next sync.
    const pulls = (JSON.parse(row.pulls) as MirroredPull[]).map((pull) => ({ ...pull, assignees: pull.assignees ?? [] }))
    return { pulls, after: row.open_after }
  }

  /** Swaps the repo's open pulls in. Says whether they differ from before. */
  #write(key: string, pulls: MirroredPull[], after: string | null): boolean {
    const json = JSON.stringify(pulls)
    const before = this.#deps.db.get<{ pulls: string }>('SELECT pulls FROM pr_list WHERE repo = ?', key)?.pulls
    this.#deps.db.transaction(() => {
      this.#deps.db.run(
        'INSERT INTO pr_list (repo, pulls, open_after) VALUES (?, ?, ?) ON CONFLICT (repo) DO UPDATE SET pulls = excluded.pulls, open_after = excluded.open_after',
        key, json, after,
      )
      this.#deps.db.run(
        'INSERT INTO sync_state (resource, fetched_at) VALUES (?, ?) ON CONFLICT (resource) DO UPDATE SET fetched_at = excluded.fetched_at',
        resource(key), this.#deps.now(),
      )
    })
    return before !== json
  }
}

const resource = (repo: string) => `list:${repo}`
