import type { ReviewStatus } from '@gouda/protocol/domain.ts'
import type { PullReview, RepoPull } from './client.ts'

type ReadReviews = (repo: string, number: number) => Promise<PullReview[]>

const same = (a: string | null, b: string) => a != null && a.toLowerCase() === b.toLowerCase()

/** Whether `login` opened the pull request. One whose author's account is gone is someone else's. */
export const openedBy = (pr: Pick<RepoPull, 'author'>, login: string) => same(pr.author, login)

/**
 * Where `login`'s review stands from their reviews, oldest first: their latest approval, request for changes or
 * dismissal decides, and a comment after it, or with none of those, counts as feedback.
 */
export function reviewStatus(reviews: PullReview[], login: string): ReviewStatus {
  const theirs = reviews.filter((r) => same(r.author, login) && r.state !== 'PENDING')
  const verdict = theirs.findLastIndex((r) => r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED' || r.state === 'DISMISSED')
  const state = theirs[verdict]?.state
  if (state === 'APPROVED') return 'approved'
  if (state === 'CHANGES_REQUESTED') return 'in_revision'
  return theirs.slice(verdict + 1).some((r) => r.state === 'COMMENTED') ? 'in_revision' : 'reviewing'
}

/**
 * Where the user's review of each of someone else's open pull requests stands. Being asked to review it again puts it
 * back to waiting on them; otherwise its reviews are read, again only once it has changed. A read that fails keeps
 * what was known.
 */
export class MyReviews {
  readonly #known = new Map<string, { updatedAt: number; review: ReviewStatus }>()

  /** `read` lists a pull request's reviews, oldest first. */
  async annotate(pulls: Record<string, RepoPull>, login: string, read: ReadReviews): Promise<Record<string, RepoPull>> {
    const reviewed = await Promise.all(Object.entries(pulls).map(async ([worktreeId, pr]): Promise<[string, RepoPull]> => {
      if (openedBy(pr, login) || (pr.state !== 'open' && pr.state !== 'draft')) return [worktreeId, pr]
      if (pr.requested.some((r) => same(r, login))) return [worktreeId, { ...pr, review: 'reviewing' }]
      const review = await this.#review(pr, login, read)
      return [worktreeId, review ? { ...pr, review } : pr]
    }))
    return Object.fromEntries(reviewed)
  }

  async #review(pr: RepoPull, login: string, read: ReadReviews): Promise<ReviewStatus | undefined> {
    const key = `${pr.baseRepo.toLowerCase()}#${pr.number}`
    const known = this.#known.get(key)
    if (known?.updatedAt === pr.updatedAt) return known.review
    try {
      const review = reviewStatus(await read(pr.baseRepo, pr.number), login)
      this.#known.set(key, { updatedAt: pr.updatedAt, review })
      return review
    } catch {
      return known?.review
    }
  }
}
