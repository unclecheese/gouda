import type { Comment, Label, PullText } from '../contract.ts'
import { failure, ghError, notLoaded } from './errors.ts'
import type { PullService } from './pulls.ts'

/** A pull request as the mirror keys it: lower-case `owner/name` and a number. */
export type PullKey = { repo: string; number: number }

export type MergeMethod = 'merge' | 'squash' | 'rebase'
export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
export type LineComment = { path: string; line: number; side: 'LEFT' | 'RIGHT'; body: string }

const TEXT_FIELDS = ['title', 'body'] as const
const FULL_BODY = 'application/vnd.github.full+json'
const sameText = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').replaceAll('\r\n', '\n') === (b ?? '').replaceAll('\r\n', '\n')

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

/**
 * What Gouda posts to a pull request as the user, for the PR tool's routes and Claude's tools alike.
 * Each write keeps the mirror in step and announces the pull as synced.
 */
export class PullWrites {
  readonly #pulls: PullService

  constructor(pulls: PullService) {
    this.#pulls = pulls
  }

  async merge(pull: PullKey, method: MergeMethod): Promise<{ state: 'merged' }> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    const res = await this.#pulls.client.rest(token, `/repos/${repo}/pulls/${number}/merge`, { method: 'PUT', body: { merge_method: method } })
    if (res.status === 405 || res.status === 409) throw failure(409, 'merge_failed')
    const error = ghError(res)
    if (error) throw error
    return this.#patched(repo, number, { state: 'merged' as const })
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
   * field written is checked against `base`, the value the writer started from, on a fresh read, and
   * one GitHub has changed since refuses the whole edit. A field not written is never sent, so a title
   * edit can't undo a description edit made elsewhere.
   */
  async edit(pull: PullKey, edit: Partial<PullText>, base: Partial<PullText>): Promise<PullText> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    const path = `/repos/${repo}/pulls/${number}`
    const current = await renderedText(await this.#pulls.client.restOk(token, path, { accept: FULL_BODY }))
    const moved = TEXT_FIELDS.filter((field) => edit[field] !== undefined && !sameText(current[field], base[field]))
    if (moved.length) {
      this.#mirrorText(repo, number, current)
      throw failure(409, 'pull_edited', { current: Object.fromEntries(moved.map((field) => [field, current[field]])) })
    }
    const written = await renderedText(await this.#pulls.client.restOk(token, path, { method: 'PATCH', body: edit, accept: FULL_BODY }))
    this.#mirrorText(repo, number, written)
    return { title: written.title, body: written.body }
  }

  async addLabel(pull: PullKey, name: string): Promise<Label[]> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    return this.#labels(repo, number, await this.#pulls.client.restOk(token, `/repos/${repo}/issues/${number}/labels`, { method: 'POST', body: { labels: [name] } }))
  }

  async removeLabel(pull: PullKey, name: string): Promise<Label[]> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    return this.#labels(repo, number, await this.#pulls.client.restOk(token, `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`, { method: 'DELETE' }))
  }

  async requestReviewer(pull: PullKey, login: string): Promise<string[]> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    return this.#reviewers(repo, number, await this.#pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/requested_reviewers`, { method: 'POST', body: { reviewers: [login] } }))
  }

  async removeReviewer(pull: PullKey, login: string): Promise<string[]> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    return this.#reviewers(repo, number, await this.#pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/requested_reviewers`, { method: 'DELETE', body: { reviewers: [login] } }))
  }

  async review(pull: PullKey, event: ReviewEvent, body: string): Promise<void> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    await this.#pulls.client.restOk(token, `/repos/${repo}/pulls/${number}/reviews`, { method: 'POST', body: { event, body } })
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
    this.#pulls.synced(repo, number)
    return patch
  }

  #mirrorText(repo: string, number: number, text: PullText & { bodyHtml: string | null }): void {
    this.#pulls.mirror.updateText(repo, number, text)
    this.#pulls.synced(repo, number)
  }

  async #labels(repo: string, number: number, res: Response): Promise<Label[]> {
    const labels = ((await res.json()) as Label[]).map((l) => ({ name: l.name, color: l.color ?? null }))
    this.#pulls.mirror.replaceLabels(repo, number, labels)
    this.#pulls.synced(repo, number)
    return labels
  }

  async #reviewers(repo: string, number: number, res: Response): Promise<string[]> {
    const logins = ((await res.json()) as { requested_reviewers?: Array<{ login: string }> }).requested_reviewers?.map((u) => u.login) ?? []
    this.#pulls.mirror.replaceReviewers(repo, number, logins)
    this.#pulls.synced(repo, number)
    return logins
  }
}
