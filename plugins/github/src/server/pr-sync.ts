import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { RepoPull } from './client.ts'

const STATE_RANK: Record<PullRequest['state'], number> = { open: 0, draft: 1, merged: 2, closed: 3 }
const isOpen = (pr: PullRequest) => pr.state === 'open' || pr.state === 'draft'

const sameRepo = (a: string | null, b: string) => a != null && a.toLowerCase() === b.toLowerCase()
const ownPull = (pr: RepoPull, repo: string) => sameRepo(pr.headRepo, repo) && sameRepo(pr.baseRepo, repo)

const publicPull = ({ number, title, url, state, headBranch, updatedAt }: RepoPull): PullRequest =>
  ({ number, title, url, state, headBranch, updatedAt })

/**
 * Picks each live worktree's pull request by head branch: open first, then the most recent. Only
 * pulls from `repo` itself count, never a fork's, and a branch with two open pulls links to neither.
 */
export function linkPulls(worktrees: Worktree[], pulls: RepoPull[], repo: string): Record<string, PullRequest> {
  const byBranch = new Map<string, RepoPull | null>()
  for (const pr of pulls) {
    if (!ownPull(pr, repo)) continue
    const current = byBranch.get(pr.headBranch)
    if (current === null) continue
    if (current && isOpen(current) && isOpen(pr)) byBranch.set(pr.headBranch, null)
    else if (!current || STATE_RANK[pr.state] < STATE_RANK[current.state] || (STATE_RANK[pr.state] === STATE_RANK[current.state] && pr.updatedAt > current.updatedAt)) {
      byBranch.set(pr.headBranch, pr)
    }
  }
  const linked: Record<string, PullRequest> = {}
  for (const worktree of worktrees) {
    if (worktree.archivedAt != null) continue
    const pr = byBranch.get(worktree.branch)
    if (pr) linked[worktree.id] = publicPull(pr)
  }
  return linked
}

/** The one open pull a branch search found, if it's unambiguous and from the repo itself. */
export function discoveredPull(pulls: RepoPull[], repo: string, branch: string): PullRequest | null {
  if (pulls.length !== 1) return null
  const pr = pulls[0]!
  return isOpen(pr) && pr.headBranch === branch && ownPull(pr, repo) ? publicPull(pr) : null
}

/** Holds the latest links, writes prNumber back to worktree rows, and announces changes. */
export class PrLinks {
  #links: Record<string, PullRequest> = {}
  readonly #ctx: ServiceContext

  constructor(ctx: ServiceContext) {
    this.#ctx = ctx
  }

  all(): Record<string, PullRequest> {
    return this.#links
  }

  link(worktreeId: string, pr: PullRequest): void {
    this.replace({ ...this.#links, [worktreeId]: pr })
  }

  replace(next: Record<string, PullRequest>): void {
    for (const project of this.#ctx.projects.list()) {
      for (const worktree of this.#ctx.worktrees.list(project.id)) {
        const number = next[worktree.id]?.number ?? null
        if (worktree.prNumber !== number) this.#ctx.worktrees.update(worktree.id, { prNumber: number })
      }
    }
    if (JSON.stringify(next) === JSON.stringify(this.#links)) return
    this.#links = next
    this.#ctx.events.publish('github:prs', next)
  }
}
