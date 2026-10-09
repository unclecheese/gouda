import type { Comment } from '../contract.ts'
import { notLoaded } from './errors.ts'
import { detailResource, type PullService } from './pulls.ts'

/** A pull request as the mirror keys it: lower-case `owner/name` and a number. */
export type PullKey = { repo: string; number: number }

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
    this.#pulls.mirror.invalidate(detailResource(repo, number))
    this.#pulls.synced(repo, number)
  }

  async resolve(pull: PullKey, threadId: string, resolved: boolean): Promise<void> {
    const { repo, number, token } = await mirroredTarget(this.#pulls, pull)
    const field = resolved ? 'resolveReviewThread' : 'unresolveReviewThread'
    await this.#pulls.client.graphql(token, `mutation($id:ID!){ ${field}(input:{threadId:$id}){ thread { id } } }`, { id: threadId })
    this.#pulls.mirror.setThreadResolved(repo, number, threadId, resolved)
    this.#pulls.synced(repo, number)
  }
}
