import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { PrLinked, PullRequestRef } from '../contract.ts'
import type { RepoPull } from './client.ts'

const STATE_RANK: Record<PullRequest['state'], number> = { open: 0, draft: 1, merged: 2, closed: 3 }
const isOpen = (pr: PullRequest) => pr.state === 'open' || pr.state === 'draft'

const sameRepo = (a: string | null, b: string) => a != null && a.toLowerCase() === b.toLowerCase()
const ownPull = (pr: RepoPull, repo: string) => sameRepo(pr.headRepo, repo) && sameRepo(pr.baseRepo, repo)

/** A link as sync finds it. One carried over from before has only what a link keeps. */
type FoundPull = PullRequest & Partial<Pick<RepoPull, 'baseBranch' | 'headSha'>>

const publicPull = ({ number, title, url, state, headBranch, updatedAt }: FoundPull): PullRequest =>
  ({ number, title, url, state, headBranch, updatedAt })

const pullRef = (pr: FoundPull): PullRequestRef =>
  ({ number: pr.number, title: pr.title, url: pr.url, base: pr.baseBranch ?? null, head: pr.headBranch, headSha: pr.headSha ?? null })

/**
 * Picks each live worktree's pull request by head branch: open first, then the most recent. Only
 * pulls from `repo` itself count, never a fork's, and a branch with two open pulls links to neither.
 */
export function linkPulls(worktrees: Worktree[], pulls: RepoPull[], repo: string): Record<string, RepoPull> {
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
  const linked: Record<string, RepoPull> = {}
  for (const worktree of worktrees) {
    if (worktree.archivedAt != null) continue
    const pr = byBranch.get(worktree.branch)
    if (pr) linked[worktree.id] = pr
  }
  return linked
}

/** The one open pull a branch search found, if it's unambiguous and from the repo itself. */
export function discoveredPull(pulls: RepoPull[], repo: string, branch: string): RepoPull | null {
  if (pulls.length !== 1) return null
  const pr = pulls[0]!
  return isOpen(pr) && pr.headBranch === branch && ownPull(pr, repo) ? pr : null
}

/**
 * Holds the latest links, writes prNumber back to worktree rows, and announces changes. A worktree
 * whose row had no pull request and now has an open one is announced on its own, as `github:pr-linked`.
 */
export class PrLinks {
  #links: Record<string, PullRequest> = {}
  readonly #ctx: ServiceContext

  constructor(ctx: ServiceContext) {
    this.#ctx = ctx
  }

  all(): Record<string, PullRequest> {
    return this.#links
  }

  link(worktreeId: string, pr: FoundPull): void {
    this.replace({ ...this.#links, [worktreeId]: pr })
  }

  replace(found: Record<string, FoundPull>): void {
    const opened: PrLinked[] = []
    for (const project of this.#ctx.projects.list()) {
      for (const worktree of this.#ctx.worktrees.list(project.id)) {
        const pr = found[worktree.id]
        const number = pr?.number ?? null
        if (worktree.prNumber === number) continue
        this.#ctx.worktrees.update(worktree.id, { prNumber: number })
        if (worktree.prNumber == null && pr && isOpen(pr)) opened.push({ worktreeId: worktree.id, pr: pullRef(pr) })
      }
    }
    const next = Object.fromEntries(Object.entries(found).map(([worktreeId, pr]) => [worktreeId, publicPull(pr)]))
    if (JSON.stringify(next) !== JSON.stringify(this.#links)) {
      this.#links = next
      this.#ctx.events.publish('github:prs', next)
    }
    for (const linked of opened) this.#ctx.events.publish('github:pr-linked', linked satisfies PrLinked)
  }
}
