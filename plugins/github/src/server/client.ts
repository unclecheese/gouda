import type { PullRequest, ReviewStatus } from '@gouda/protocol/domain.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { DevicePoll, DeviceStart } from '../contract.ts'
import { failure, ghError } from './errors.ts'

const SCOPES = 'repo read:org read:user'
const REQUEST_TIMEOUT_MS = 15_000
const TERMINAL_ERRORS = new Set(['expired_token', 'access_denied', 'unsupported_grant_type', 'incorrect_client_credentials'])

export class GitHubUnauthorized extends Error {}

/** `owner/name` as the owner and repo GraphQL queries take. */
export const ownerAndName = (repo: string) => {
  const [owner, name] = repo.split('/')
  return { owner, repo: name }
}

export type GitHubEndpoints = { apiBase: string; webBase: string; clientId: string }

type RawPull = {
  number: number
  title: string
  state: string
  draft?: boolean
  merged_at?: string | null
  html_url: string
  updated_at: string
  head: { ref: string; sha: string | null; repo: { full_name: string } | null }
  base: { ref: string; repo: { full_name: string } }
  user?: { login: string } | null
  requested_reviewers?: Array<{ login: string }>
  labels?: Array<{ name: string }>
}

/**
 * A pull request with the repos it goes between, which linking needs to turn down forks, and the users asked to
 * review it. `review` is where the user's own review of it stands, once it has been read.
 */
export type RepoPull = Omit<PullRequest, 'mine' | 'review'> & {
  headRepo: string | null
  baseRepo: string
  baseBranch: string
  headSha: string | null
  requested: string[]
  labels: string[]
  review?: ReviewStatus
}

/** A review as GitHub lists it: who left it, and APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED or PENDING. */
export type PullReview = { author: string | null; state: string }

const REVIEWS_PER_PAGE = 100
const MAX_REVIEW_PAGES = 5

const toPull = (p: RawPull): RepoPull => ({
  number: p.number,
  title: p.title,
  url: p.html_url,
  state: p.merged_at ? 'merged' : p.state === 'closed' ? 'closed' : p.draft ? 'draft' : 'open',
  headBranch: p.head.ref,
  updatedAt: Date.parse(p.updated_at) || 0,
  headRepo: p.head.repo?.full_name ?? null,
  baseRepo: p.base.repo.full_name,
  baseBranch: p.base.ref,
  headSha: p.head.sha ?? null,
  author: p.user?.login ?? null,
  requested: (p.requested_reviewers ?? []).map((r) => r.login),
  labels: (p.labels ?? []).map((label) => label.name),
})

/** A pull request to open, from `head` into `base`, both branches of the repo itself. */
export type NewPull = { head: string; base: string; title: string; body: string; draft: boolean }

/** GitHub's own reason for turning a write down, from a 422's `errors`, else its `message`. */
export async function validationMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { message?: string; errors?: Array<{ message?: string } | string> }
  const reasons = (body.errors ?? []).flatMap((e) => (typeof e === 'string' ? [e] : e.message ? [e.message] : []))
  return reasons.join(' ') || body.message || "GitHub didn't accept that."
}

export class GitHubClient {
  readonly #endpoints: GitHubEndpoints

  constructor(endpoints: GitHubEndpoints) {
    this.#endpoints = endpoints
  }

  async startDevice(): Promise<DeviceStart> {
    const body = await this.#form('/login/device/code', { client_id: this.#endpoints.clientId, scope: SCOPES })
    if (!body.device_code || !body.user_code || !body.verification_uri) throw new Error('GitHub did not issue a device code.')
    return {
      deviceCode: String(body.device_code),
      userCode: String(body.user_code),
      verificationUri: String(body.verification_uri),
      expiresIn: Number(body.expires_in ?? 900),
      interval: Number(body.interval ?? 5),
    }
  }

  /** One poll. `token` is set once the user has approved the code. */
  async pollDevice(deviceCode: string): Promise<Exclude<DevicePoll, { status: 'connected' }> | { status: 'token'; token: string }> {
    const body = await this.#form('/login/oauth/access_token', {
      client_id: this.#endpoints.clientId,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    })
    if (typeof body.error === 'string') {
      if (TERMINAL_ERRORS.has(body.error)) return { status: body.error === 'access_denied' ? 'denied' : 'expired' }
      return { status: 'pending', slowDown: body.error === 'slow_down' }
    }
    if (typeof body.access_token !== 'string') throw new Error('GitHub returned no access token.')
    return { status: 'token', token: body.access_token }
  }

  async user(token: string): Promise<{ login: string; avatarUrl: string | null; scopes: string[] }> {
    const res = await this.#api(token, '/user')
    const body = (await res.json()) as { login: string; avatar_url?: string }
    const scopes = (res.headers.get('x-oauth-scopes') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    return { login: body.login, avatarUrl: body.avatar_url ?? null, scopes }
  }

  /** Open pull requests into `repo` from `branch` of `headRepo`, the repo itself unless named, at most two: two means it's ambiguous. */
  async openPullsFor(token: string, repo: string, branch: string, headRepo = repo): Promise<RepoPull[]> {
    const query = new URLSearchParams({ state: 'open', head: `${headRepo.split('/')[0]}:${branch}`, per_page: '2' })
    const res = await this.#api(token, `/repos/${repo}/pulls?${query}`)
    return ((await res.json()) as RawPull[]).map(toPull)
  }

  async pull(token: string, repo: string, number: number): Promise<RepoPull> {
    const res = await this.rest(token, `/repos/${repo}/pulls/${number}`)
    if (res.status === 404) throw failure(404, 'pull_not_found')
    const error = ghError(res)
    if (error) throw error
    return toPull((await res.json()) as RawPull)
  }

  /** The pull request's reviews, oldest first. */
  async reviews(token: string, repo: string, number: number): Promise<PullReview[]> {
    const reviews: PullReview[] = []
    for (let page = 1; page <= MAX_REVIEW_PAGES; page++) {
      const res = await this.restOk(token, `/repos/${repo}/pulls/${number}/reviews?per_page=${REVIEWS_PER_PAGE}&page=${page}`)
      const batch = (await res.json()) as Array<{ user: { login: string } | null; state: string }>
      reviews.push(...batch.map((r) => ({ author: r.user?.login ?? null, state: r.state })))
      if (batch.length < REVIEWS_PER_PAGE) break
    }
    return reviews
  }

  /** Opens a pull request. A refusal, such as one already open from `head`, carries GitHub's words. */
  async createPull(token: string, repo: string, pull: NewPull): Promise<RepoPull> {
    const res = await this.rest(token, `/repos/${repo}/pulls`, { method: 'POST', body: pull })
    if (res.status === 422) throw new HttpError(422, 'pull_rejected', await validationMessage(res))
    const error = ghError(res)
    if (error) throw error
    return toPull((await res.json()) as RawPull)
  }

  /** The repo `repo` was forked from, or null when it isn't a fork or GitHub can't say. */
  async parentRepo(token: string, repo: string): Promise<string | null> {
    const res = await this.rest(token, `/repos/${repo}`)
    if (!res.ok) return null
    return ((await res.json()) as { parent?: { full_name?: string } }).parent?.full_name ?? null
  }

  /** The repo's branch names, the first 100 GitHub lists. */
  async branches(token: string, repo: string): Promise<string[]> {
    const res = await this.restOk(token, `/repos/${repo}/branches?per_page=100`)
    return ((await res.json()) as Array<{ name: string }>).map((b) => b.name)
  }

  /** A REST call whose response the caller reads, failures included. */
  rest(token: string, path: string, init: { method?: string; body?: unknown; accept?: string; redirect?: RequestRedirect } = {}): Promise<Response> {
    return fetch(this.#endpoints.apiBase + path, {
      method: init.method ?? 'GET',
      redirect: init.redirect,
      headers: {
        ...this.#headers(token),
        ...(init.accept ? { accept: init.accept } : {}),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  }

  /** A REST call that throws the error taxonomy on failure. */
  async restOk(token: string, path: string, init: Parameters<GitHubClient['rest']>[2] = {}): Promise<Response> {
    const res = await this.rest(token, path, init)
    const error = ghError(res)
    if (error) throw error
    return res
  }

  /** GraphQL. An answer carrying `errors` counts as failed: `onErrors` names the failure, `github_unavailable` by default. */
  async graphql<T>(token: string, query: string, variables: Record<string, unknown>, onErrors = () => failure(502, 'github_unavailable')): Promise<T> {
    const res = await fetch(`${this.#endpoints.apiBase}/graphql`, {
      method: 'POST',
      headers: { ...this.#headers(token), 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const error = ghError(res)
    if (error) throw error
    const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: unknown[] }
    if (body.errors?.length) throw onErrors()
    return body.data as T
  }

  #headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'Gouda' }
  }

  async #api(token: string, path: string): Promise<Response> {
    const res = await fetch(this.#endpoints.apiBase + path, { headers: this.#headers(token) })
    if (res.status === 401) throw new GitHubUnauthorized('GitHub rejected the stored token.')
    if (!res.ok) throw new Error(`GitHub ${path.split('?')[0]} returned ${res.status}.`)
    return res
  }

  async #form(path: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    const res = await fetch(this.#endpoints.webBase + path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(body).toString(),
    })
    if (!res.ok) throw new Error(`GitHub ${path} returned ${res.status}.`)
    return (await res.json().catch(() => ({}))) as Record<string, unknown>
  }
}
