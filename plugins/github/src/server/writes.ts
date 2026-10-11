import { createHash } from 'node:crypto'
import { HttpError } from '@gouda/server/http.ts'
import type { Comment, Label, MergeMethod, PullText, RequestedReviewers, Team } from '../contract.ts'
import { validationMessage } from './client.ts'
import { failure, ghError, notLoaded } from './errors.ts'
import { branchFacts, branchRefusal } from './merge-settings.ts'
import type { PrLinks } from './pr-sync.ts'
import type { PullService } from './pulls.ts'

/** A pull request as the mirror keys it: lower-case `owner/name` and a number. */
export type PullKey = { repo: string; number: number }

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
export type LineComment = { path: string; line: number; side: 'LEFT' | 'RIGHT'; body: string }
/** A line comment that goes out with a review. With `startLine` and `startSide` it spans the lines from there to `line`. */
export type ReviewComment = LineComment & { startLine?: number | null; startSide?: 'LEFT' | 'RIGHT' | null }
/** People by login and teams by slug. */
export type Reviewers = { logins?: string[]; teams?: string[] }

const reviewComment = ({ path, line, side, startLine, startSide, body }: ReviewComment) => ({
  path,
  line,
  side,
  ...(startLine != null ? { start_line: startLine, start_side: startSide ?? side } : {}),
  body,
})

/** A review GitHub turned down, in words: its own-pull and one-pending-review refusals get Gouda's, anything else keeps GitHub's. */
async function reviewRefusal(res: Response): Promise<HttpError> {
  const reason = await validationMessage(res)
  if (/your own pull request/i.test(reason)) {
    return new HttpError(422, 'own_pull', "GitHub doesn't let you approve or request changes on your own pull request. Leave a Comment review instead.")
  }
  if (/one pending review/i.test(reason)) {
    return new HttpError(422, 'pending_review_exists', 'You already have a pending review on this pull request on github.com. Submit or discard it there first.')
  }
  return new HttpError(422, 'review_rejected', reason)
}

const reviewersBody = ({ logins = [], teams = [] }: Reviewers) => ({
  ...(logins.length ? { reviewers: logins } : {}),
  ...(teams.length ? { team_reviewers: teams } : {}),
})

const TEXT_FIELDS = ['title', 'body'] as const
const FULL_BODY = 'application/vnd.github.full+json'
const plain = (text: string | null | undefined) => (text ?? '').replaceAll('\r\n', '\n')
const FINGERPRINT_LENGTH = 8
const fingerprint = (text: string | null | undefined) => createHash('sha256').update(plain(text)).digest('hex').slice(0, FINGERPRINT_LENGTH)

/** A pull's title and description as one short token, for an edit to start from in place of the text itself. */
export const textVersion = (text: PullText) => TEXT_FIELDS.map((field) => fingerprint(text[field])).join('')

/** What an edit started from: the value of each field it writes, or the `textVersion` of both. */
export type EditBase = Partial<PullText> | { version: string }

/** Whether GitHub's value of a field is still the one an edit started from. */
function unmoved(base: EditBase, field: (typeof TEXT_FIELDS)[number], current: PullText): boolean {
  if (!('version' in base)) return plain(current[field]) === plain(base[field])
  const at = TEXT_FIELDS.indexOf(field) * FINGERPRINT_LENGTH
  return base.version.slice(at, at + FINGERPRINT_LENGTH) === fingerprint(current[field])
}

/** A REST pull's title and description, read with its rendered body. */
async function renderedText(res: Response): Promise<PullText & { bodyHtml: string | null }> {
  const read = (await res.json()) as { title: string; body?: string | null; body_html?: string | null }
  return { title: read.title, body: read.body ?? null, bodyHtml: read.body_html ?? null }
}

/** The mirrored pull a write acts on, with the token to act as. */
export async function mirroredTarget(pulls: PullService, { repo, number }: PullKey) {
  const ref = pulls.mirror.ref(repo, number)
  if (!ref) throw notLoaded('node_id_unknown')
  return { repo, number, ref, token: await pulls.token() }
}

/** The mirrored pull a write acts on, with the head commit Gouda last read, which the write insists on. */
async function headTarget(pulls: PullService, pull: PullKey) {
  const target = await mirroredTarget(pulls, pull)
  if (!target.ref.headSha) throw notLoaded('head_sha_unknown')
  return { ...target, headSha: target.ref.headSha }
}

/**
 * What Gouda posts to a pull request as the user, for the PR tool's routes and Claude's tools alike.
 * Each write keeps the mirror and the worktree links in step and announces the pull as synced.
 */
export class PullWrites {
  readonly #pulls: PullService
  readonly #links: PrLinks

  constructor(pulls: PullService, links: PrLinks) {
    this.#pulls = pulls
    this.#links = links
  }

  /** Merges `sha`, by default the head commit Gouda last read, and never a newer one. */
  async merge(pull: PullKey, method: MergeMethod, sha?: string): Promise<{ state: 'merged' }> {
    const { repo, number, token, headSha } = await headTarget(this.#pulls, pull)
    const res = await this.#pulls.client.rest(token, `/repos/${repo}/pulls/${number}/merge`, { method: 'PUT', body: { merge_method: method, sha: sha ?? headSha } })
    if (res.status === 409) {
      await this.#reread(repo, number)
      throw failure(409, 'head_moved')
    }
    if (res.status === 405) throw new HttpError(409, 'not_mergeable', await validationMessage(res))
    const error = ghError(res)
    if (error) throw error
    return this.#patched(repo, number, { state: 'merged' as const })
  }

  /** Brings the head branch up to date with its base, as long as its head is still the commit Gouda last read. */
  async updateBranch(pull: PullKey): Promise<void> {
    const { repo, number, token, headSha } = await headTarget(this.#pulls, pull)
    const res = await this.#pulls.client.rest(token, `/repos/${repo}/pulls/${number}/update-branch`, { method: 'PUT', body: { expected_head_sha: headSha } })
    if (res.status === 422) {
      const message = await validationMessage(res)
      await this.#reread(repo, number)
      if (this.#pulls.mirror.ref(repo, number)?.headSha !== headSha) throw failure(409, 'head_moved')
      throw new HttpError(409, 'update_refused', message)
    }
    const error = ghError(res)
    if (error) throw error
    this.#pulls.written(repo, number)
  }

  /** Deletes a merged pull's head branch on GitHub, when it's the repo's own and not its default branch. A branch already gone is fine. */
  async deleteBranch(pull: PullKey): Promise<void> {
    const { repo, number } = pull
    const facts = await branchFacts(this.#pulls, pull)
    const refused = branchRefusal(facts)
    if (refused) throw failure(409, refused)
    if (facts.headRef) {
      const ref = facts.headRefName.split('/').map(encodeURIComponent).join('/')
      const res = await this.#pulls.client.rest(await this.#pulls.token(), `/repos/${repo}/git/refs/heads/${ref}`, { method: 'DELETE' })
      const error = res.status === 422 ? null : ghError(res)
      if (error) throw error
    }
    this.#pulls.synced(repo, number)
  }

  async enableAutoMerge(pull: PullKey, method: MergeMethod): Promise<{ autoMergeEnabled: true }> {
    const { repo, number, ref, token } = await mirroredTarget(this.#pulls, pull)
    await this.#pulls.client.graphql(
      token,
      'mutation($id:ID!,$m:PullRequestMergeMethod!){ enablePullRequestAutoMerge(input:{pullRequestId:$id, mergeMethod:$m}){ clientMutationId } }',
      { id: ref.nodeId, m: method.toUpperCase() },
      () => failure(422, 'auto_merge_not_allowed'),
    )
    return this.#patched(repo, number, { autoMergeEnabled: true })
  }

  disableAutoMerge(pull: PullKey): Promise<{ autoMergeEnabled: false }> {
    return this.#flip(pull, 'mutation($id:ID!){ disablePullRequestAutoMerge(input:{pullRequestId:$id}){ clientMutationId } }', { autoMergeEnabled: false })
  }

  /** Converts the pull to a draft, or marks it ready for review. */
  setDraft(pull: PullKey, draft: boolean): Promise<{ draft: boolean }> {
    const mutation = draft
      ? 'mutation($id:ID!){ convertPullRequestToDraft(input:{pullRequestId:$id}){ clientMutationId } }'
      : 'mutation($id:ID!){ markPullRequestReadyForReview(input:{pullRequestId:$id}){ clientMutationId } }'
    return this.#flip(pull, mutation, { draft })
  }

  /** Closes or reopens the pull. */
  async setState(pull: PullKey, state: 'closed' | 'open'): Promise<{ state: 'closed' | 'open' }> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    await this.#pulls.client.restOk(token, `/repos/${repo}/pulls/${number}`, { method: 'PATCH', body: { state } })
    return this.#patched(repo, number, { state })
  }

  /**
   * Rewrites the title, the description, or both. GitHub has no compare-and-set for this, so each
   * field written is checked against `base`, what the writer started from, on a fresh read, and
   * one GitHub has changed since refuses the whole edit. A field not written is never sent, so a title
   * edit can't undo a description edit made elsewhere.
   */
  async edit(pull: PullKey, edit: Partial<PullText>, base: EditBase): Promise<PullText> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    const path = `/repos/${repo}/pulls/${number}`
    const current = await renderedText(await this.#pulls.client.restOk(token, path, { accept: FULL_BODY }))
    const moved = TEXT_FIELDS.filter((field) => edit[field] !== undefined && !unmoved(base, field, current))
    if (moved.length) {
      this.#mirrorText(repo, number, current)
      throw failure(409, 'pull_edited', { current: Object.fromEntries(moved.map((field) => [field, current[field]])) })
    }
    const written = await renderedText(await this.#pulls.client.restOk(token, path, { method: 'PATCH', body: edit, accept: FULL_BODY }))
    this.#mirrorText(repo, number, written)
    return { title: written.title, body: written.body }
  }

  async addLabels(pull: PullKey, names: string[]): Promise<Label[]> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    return this.#labels(repo, number, await this.#pulls.client.restOk(token, `/repos/${repo}/issues/${number}/labels`, { method: 'POST', body: { labels: names } }))
  }

  async removeLabel(pull: PullKey, name: string): Promise<Label[]> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    return this.#labels(repo, number, await this.#pulls.client.restOk(token, `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`, { method: 'DELETE' }))
  }

  async requestReviewers(pull: PullKey, reviewers: Reviewers): Promise<RequestedReviewers> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    return this.#reviewers(repo, number, await this.#pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/requested_reviewers`, { method: 'POST', body: reviewersBody(reviewers) }))
  }

  async removeReviewers(pull: PullKey, reviewers: Reviewers): Promise<RequestedReviewers> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    return this.#reviewers(repo, number, await this.#pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/requested_reviewers`, { method: 'DELETE', body: reviewersBody(reviewers) }))
  }

  /** Submits a review at the pull's head commit: the verdict, its body and its line comments, all in one. */
  async review(pull: PullKey, event: ReviewEvent, body: string, comments: ReviewComment[] = []): Promise<void> {
    const { repo, number, ref, token } = await mirroredTarget(this.#pulls, pull)
    if (!ref.headSha) throw notLoaded('head_sha_unknown')
    const res = await this.#pulls.client.rest(token, `/repos/${repo}/pulls/${number}/reviews`, {
      method: 'POST',
      body: { event, body, commit_id: ref.headSha, comments: comments.map(reviewComment) },
    })
    if (res.status === 422) throw await reviewRefusal(res)
    const error = ghError(res)
    if (error) throw error
    this.#pulls.written(repo, number)
  }

  /** Re-runs a workflow run's failed jobs. */
  async rerun(pull: PullKey, runId: number): Promise<void> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    await this.#pulls.client.restOk(token, `/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`, { method: 'POST' })
    this.#pulls.written(repo, number)
  }

  /** Comments on one line of the pull's head commit. */
  async lineComment(pull: PullKey, { path, line, side, body }: LineComment): Promise<void> {
    const { repo, number, ref, token } = await mirroredTarget(this.#pulls, pull)
    if (!ref.headSha) throw notLoaded('head_sha_unknown')
    await this.#pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/comments`, { method: 'POST', body: { body, commit_id: ref.headSha, path, line, side } })
    this.#pulls.written(repo, number)
  }

  /** Comments on the pull request's conversation. */
  async comment(pull: PullKey, body: string): Promise<Comment> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    const res = await this.#pulls.client.restOk(token, `/repos/${repo}/issues/${number}/comments`, { method: 'POST', body: { body }, accept: 'application/vnd.github.full+json' })
    const made = (await res.json()) as { node_id: string; user: { login: string } | null; body_html?: string; created_at: string }
    const added = { id: made.node_id, author: made.user?.login ?? null, body: made.body_html ?? body, createdAt: Date.parse(made.created_at) }
    this.#pulls.mirror.addComment(repo, number, added)
    this.#pulls.synced(repo, number)
    return added
  }

  /** Replies to a review thread, by the REST id of one of its comments. */
  async reply(pull: PullKey, commentId: number, body: string): Promise<void> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    await this.#pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/comments/${commentId}/replies`, { method: 'POST', body: { body } })
    this.#pulls.written(repo, number)
  }

  async resolve(pull: PullKey, threadId: string, resolved: boolean): Promise<void> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    const field = resolved ? 'resolveReviewThread' : 'unresolveReviewThread'
    await this.#pulls.client.graphql(token, `mutation($id:ID!){ ${field}(input:{threadId:$id}){ thread { id } } }`, { id: threadId })
    this.#pulls.mirror.setThreadResolved(repo, number, threadId, resolved)
    this.#pulls.synced(repo, number)
  }

  async #flip<P extends { draft?: boolean; autoMergeEnabled?: boolean }>(pull: PullKey, mutation: string, patch: P): Promise<P> {
    const { repo, number, ref, token } = await mirroredTarget(this.#pulls, pull)
    await this.#pulls.client.graphql(token, mutation, { id: ref.nodeId })
    return this.#patched(repo, number, patch)
  }

  #patched<P extends { state?: string; draft?: boolean; autoMergeEnabled?: boolean }>(repo: string, number: number, patch: P): P {
    this.#pulls.mirror.update(repo, number, patch)
    const ref = this.#pulls.mirror.ref(repo, number)
    if (ref) this.#links.setState(repo, number, ref.state === 'merged' || ref.state === 'closed' ? ref.state : ref.draft ? 'draft' : 'open')
    this.#pulls.synced(repo, number)
    return patch
  }

  #mirrorText(repo: string, number: number, text: PullText & { bodyHtml: string | null }): void {
    this.#pulls.mirror.updateText(repo, number, text)
    this.#pulls.synced(repo, number)
  }

  /** Reads the pull again after GitHub turned a write down over its head, or marks it stale when that read fails. */
  async #reread(repo: string, number: number): Promise<void> {
    await this.#pulls.refresh(repo, number).catch(() => this.#pulls.written(repo, number))
  }

  async #labels(repo: string, number: number, res: Response): Promise<Label[]> {
    const labels = ((await res.json()) as Label[]).map((l) => ({ name: l.name, color: l.color ?? null }))
    this.#pulls.mirror.replaceLabels(repo, number, labels)
    this.#pulls.synced(repo, number)
    return labels
  }

  async #reviewers(repo: string, number: number, res: Response): Promise<RequestedReviewers> {
    const body = (await res.json()) as { requested_reviewers?: Array<{ login: string }>; requested_teams?: Team[] }
    const requested = {
      reviewers: body.requested_reviewers?.map((u) => u.login) ?? [],
      teams: body.requested_teams?.map((t) => ({ slug: t.slug, name: t.name ?? t.slug })) ?? [],
    }
    this.#pulls.mirror.replaceReviewers(repo, number, requested)
    this.#pulls.synced(repo, number)
    return requested
  }
}
