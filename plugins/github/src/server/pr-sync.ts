import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import type { ServiceContext } from '@gouda/server/service.ts'

const STATE_RANK: Record<PullRequest['state'], number> = { open: 0, draft: 1, merged: 2, closed: 3 }

/** Picks each live, non-primary worktree's pull request by head branch: open first, then the most recent. */
export function linkPulls(worktrees: Worktree[], pulls: PullRequest[]): Record<string, PullRequest> {
  const byBranch = new Map<string, PullRequest>()
  for (const pr of pulls) {
    const current = byBranch.get(pr.headBranch)
    if (!current || STATE_RANK[pr.state] < STATE_RANK[current.state] || (STATE_RANK[pr.state] === STATE_RANK[current.state] && pr.updatedAt > current.updatedAt)) {
      byBranch.set(pr.headBranch, pr)
    }
  }
  const linked: Record<string, PullRequest> = {}
  for (const worktree of worktrees) {
    if (worktree.isPrimary || worktree.archivedAt != null) continue
    const pr = byBranch.get(worktree.branch)
    if (pr) linked[worktree.id] = pr
  }
  return linked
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

  replace(next: Record<string, PullRequest>): void {
    for (const project of this.#ctx.projects.list()) {
      for (const worktree of this.#ctx.worktrees.list(project.id)) {
        const number = next[worktree.id]?.number ?? null
        if (worktree.prNumber !== number && !worktree.isPrimary) this.#ctx.worktrees.update(worktree.id, { prNumber: number })
      }
    }
    if (JSON.stringify(next) === JSON.stringify(this.#links)) return
    this.#links = next
    this.#ctx.events.publish('github:prs', next)
  }
}
