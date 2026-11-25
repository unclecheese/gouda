import { forkPullOn, type Project, type PullRequest, type Worktree } from '@gouda/protocol/domain.ts'
import type { Database } from '@gouda/server/db.ts'
import type { Git } from '@gouda/server/git.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { PrClosed, PrLinked, PrLinkVia, PullRequestRef } from '../contract.ts'
import type { RepoPull } from './client.ts'
import { openedBy } from './reviews.ts'

const STATE_RANK: Record<PullRequest['state'], number> = { open: 0, draft: 1, merged: 2, closed: 3 }
const isOpen = (pr: Pick<PullRequest, 'state'>) => pr.state === 'open' || pr.state === 'draft'

export const sameRepo = (a: string | null, b: string) => a != null && a.toLowerCase() === b.toLowerCase()
/** Whether a pull request goes into `repo` from a branch of `head`. */
const pullFrom = (pr: RepoPull, repo: string, head: string) => sameRepo(pr.headRepo, head) && sameRepo(pr.baseRepo, repo)
/** Whether a pull request goes from a branch of `repo` itself into `repo`, not from a fork. */
export const ownPull = (pr: RepoPull, repo: string) => pullFrom(pr, repo, repo)

/**
 * The GitHub repo each of `branches` pushes to: the project's own when it pushes to the base remote, else its push
 * remote's, or null when that remote isn't on GitHub.
 */
export async function pushRepos(git: Git, project: Project, branches: string[]): Promise<Map<string, string | null>> {
  const remotes = await git.remotes(project.repoPath)
  return new Map(await Promise.all(branches.map(async (branch): Promise<[string, string | null]> => {
    const remote = await git.pushRemote(project.repoPath, branch)
    return [branch, remote === project.baseRemote ? project.githubRepo : remotes.find((r) => r.name === remote)?.githubRepo ?? null]
  })))
}

/** The project's remotes on GitHub, by their repo in lower case: the base remote for the project's own repo. */
export async function remoteRepos(git: Git, project: Project): Promise<Map<string, string>> {
  const repos = new Map<string, string>()
  for (const remote of await git.remotes(project.repoPath)) if (remote.githubRepo) repos.set(remote.githubRepo.toLowerCase(), remote.name)
  if (project.githubRepo) repos.set(project.githubRepo.toLowerCase(), project.baseRemote)
  return repos
}

/** A pull request as the app shows it. Without a connected account to tell, each one counts as the user's own. */
export function publicPull({ number, title, url, state, headBranch, updatedAt, author, review }: RepoPull, login: string | null): PullRequest {
  const mine = login == null || openedBy({ author }, login)
  return { number, title, url, state, headBranch, updatedAt, author, mine, review: mine ? null : review ?? 'reviewing' }
}

/** A pull request as the github events carry it, and nothing more. */
export const pullRequestRef = ({ number, title, url, base, head, headSha, author, draft, labels }: PullRequestRef): PullRequestRef => ({ number, title, url, base, head, headSha, author, draft, labels })

const headKey = (repo: string, branch: string) => `${repo.toLowerCase()}:${branch}`

/**
 * Picks each live worktree's pull request into `repo` by head branch: open first, then the most recent. Only
 * pulls from the repo the branch pushes to count, as `heads` has it by branch, never a stranger's fork, and a
 * branch with two open pulls links to neither. A fork's pull request checked out read-only links by its number.
 */
export function linkPulls(worktrees: Worktree[], pulls: RepoPull[], repo: string, heads: ReadonlyMap<string, string | null>): Record<string, RepoPull> {
  const byHead = new Map<string, RepoPull | null>()
  for (const pr of pulls) {
    if (!pr.headRepo || !sameRepo(pr.baseRepo, repo)) continue
    const key = headKey(pr.headRepo, pr.headBranch)
    const current = byHead.get(key)
    if (current === null) continue
    if (current && isOpen(current) && isOpen(pr)) byHead.set(key, null)
    else if (!current || STATE_RANK[pr.state] < STATE_RANK[current.state] || (STATE_RANK[pr.state] === STATE_RANK[current.state] && pr.updatedAt > current.updatedAt)) {
      byHead.set(key, pr)
    }
  }
  const linked: Record<string, RepoPull> = {}
  for (const worktree of worktrees) {
    if (worktree.archivedAt != null) continue
    const fork = forkPullOn(worktree)
    const head = heads.get(worktree.branch)
    const pr = fork != null ? pulls.find((p) => p.number === fork && sameRepo(p.baseRepo, repo)) : head ? byHead.get(headKey(head, worktree.branch)) : undefined
    if (pr) linked[worktree.id] = pr
  }
  return linked
}

/** The one open pull into `repo` a branch search found, if it's unambiguous and from `head`, the repo the branch pushes to. */
export function discoveredPull(pulls: RepoPull[], repo: string, branch: string, head: string): RepoPull | null {
  if (pulls.length !== 1) return null
  const pr = pulls[0]!
  return isOpen(pr) && pr.headBranch === branch && pullFrom(pr, repo, head) ? pr : null
}

/** How a repo's pull requests are looked up one at a time, when its list can't be read. */
export type PullLookups = {
  pull(number: number): Promise<RepoPull>
  /** The open pull requests into the repo from `branch` of `head`, at most two. */
  openFor(branch: string, head: string): Promise<RepoPull[]>
}

/**
 * Each worktree's pull request into `repo`, looked up on its own, for a repo whose list GitHub couldn't answer:
 * a fork's by its number, one already linked by its number unless an open one has taken over its branch, and any
 * other by its branch, with `linkPulls`' rules. `looked` holds the worktrees settled either way, and leaves out
 * any whose lookup failed.
 */
export async function lookUpPulls(worktrees: Worktree[], repo: string, heads: ReadonlyMap<string, string | null>, lookups: PullLookups): Promise<{ linked: Record<string, RepoPull>; looked: Set<string> }> {
  const linked: Record<string, RepoPull> = {}
  const looked = new Set<string>()
  await Promise.all(worktrees.map(async (worktree) => {
    try {
      const pr = worktree.archivedAt == null ? await lookUpPull(worktree, repo, heads.get(worktree.branch) ?? null, lookups) : null
      if (pr) linked[worktree.id] = pr
      looked.add(worktree.id)
    } catch {
      // Left unsettled, so the worktree keeps the link it had.
    }
  }))
  return { linked, looked }
}

async function lookUpPull(worktree: Worktree, repo: string, head: string | null, lookups: PullLookups): Promise<RepoPull | null> {
  const fork = forkPullOn(worktree)
  if (fork != null) {
    const pr = await lookups.pull(fork)
    return sameRepo(pr.baseRepo, repo) ? pr : null
  }
  if (!head) return null
  const stored = worktree.prNumber != null ? await lookups.pull(worktree.prNumber) : null
  const kept = stored && stored.headBranch === worktree.branch && pullFrom(stored, repo, head) ? stored : null
  if (kept && isOpen(kept)) return kept
  return discoveredPull(await lookups.openFor(worktree.branch, head), repo, worktree.branch, head) ?? kept
}

/** A pull request as GitHub lists it, the way a trigger reads it. */
export const repoPullRef = (pr: RepoPull): PullRequestRef => pullRequestRef({ ...pr, base: pr.baseBranch, head: pr.headBranch, draft: pr.state === 'draft' })

/**
 * Holds the latest links, writes prNumber back to worktree rows, and announces changes. A worktree
 * whose row had no pull request and now has an open one is announced on its own, as `github:pr-linked`,
 * once for each pull request while the service runs, however often it is unlinked and linked again. One
 * whose open pull request is next seen merged or closed is announced as `github:pr-closed`; a pull request
 * that closed while the service wasn't running is never seen open, so it isn't. The links are saved, so they
 * hold across a restart and while no account is connected to sync them.
 */
export class PrLinks {
  #links: Record<string, PullRequest> = {}
  #pulls: Record<string, RepoPull> = {}
  /** The pull request last announced for each worktree. */
  readonly #announced = new Map<string, number>()
  /** The branch each worktree switched to that no lookup has seen since, so a pull request found there came with the switch. */
  readonly #followed = new Map<string, string>()
  readonly #ctx: ServiceContext
  readonly #login: () => string | null
  readonly #db: Database

  /** `login` is the connected account's, which tells the user's own pull requests from others'. */
  constructor(ctx: ServiceContext, login: () => string | null, db: Database) {
    this.#ctx = ctx
    this.#login = login
    this.#db = db
    this.#load()
  }

  /** The saved links of live worktrees whose row still names the same pull request. */
  #load(): void {
    const rows = new Map<string, number | null>()
    for (const project of this.#ctx.projects.list()) {
      for (const worktree of this.#ctx.worktrees.list(project.id)) if (worktree.archivedAt == null) rows.set(worktree.id, worktree.prNumber)
    }
    for (const row of this.#db.all<{ worktree_id: string; pull: string; link: string }>('SELECT worktree_id, pull, link FROM pr_links')) {
      const pull = JSON.parse(row.pull) as RepoPull
      if (rows.get(row.worktree_id) !== pull.number) continue
      this.#pulls[row.worktree_id] = pull
      this.#links[row.worktree_id] = JSON.parse(row.link) as PullRequest
    }
  }

  #save(): void {
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM pr_links')
      for (const [worktreeId, pull] of Object.entries(this.#pulls)) {
        const link = this.#links[worktreeId]
        if (link) this.#db.run('INSERT INTO pr_links (worktree_id, pull, link) VALUES (?, ?, ?)', worktreeId, JSON.stringify(pull), JSON.stringify(link))
      }
    })
  }

  /** A pull request as the app shows it. */
  public(pr: RepoPull): PullRequest {
    return publicPull(pr, this.#login())
  }

  all(): Record<string, PullRequest> {
    return this.#links
  }

  /** The links as sync found them, for a sync that can't reach a repo to carry its links over whole. */
  pulls(): Record<string, RepoPull> {
    return this.#pulls
  }

  /** `via` says how the link arose, when it's something other than finding the pull request on the worktree's branch. */
  link(worktreeId: string, pr: RepoPull, via?: PrLinkVia): void {
    this.replace({ ...this.#pulls, [worktreeId]: pr }, via ? { via: { [worktreeId]: via } } : {})
  }

  /** Moves every link to `repo`'s pull `number` to the state a write left it in, without waiting for the next sync. */
  setState(repo: string, number: number, state: PullRequest['state']): void {
    const moved = Object.entries(this.#pulls).filter(([, pr]) => pr.number === number && pr.baseRepo.toLowerCase() === repo && pr.state !== state)
    if (moved.length) this.replace({ ...this.#pulls, ...Object.fromEntries(moved.map(([worktreeId, pr]) => [worktreeId, { ...pr, state }])) })
  }

  /** Notes that a worktree switched to `branch`, dropping its link straight away when its pull request is from another branch. */
  followed(worktreeId: string, branch: string): void {
    this.#followed.set(worktreeId, branch)
    const pr = this.#pulls[worktreeId]
    if (!pr || pr.headBranch === branch) return
    const { [worktreeId]: _, ...rest } = this.#pulls
    this.replace(rest)
  }

  /**
   * `looked` names the branch each worktree's link was looked up for. A lookup for a branch the worktree
   * has since left keeps the link it has; one for the branch it switched to settles the switch. `unknown` names
   * worktrees whose link couldn't be checked: one `found` has nothing for keeps the pull request number on its row.
   * `read`, from a sync, names every worktree it read: one made since, such as a pull request checked out while it
   * was asking GitHub, keeps the link it has. `via` says how a new link arose, by worktree.
   */
  replace(
    found: Record<string, RepoPull>,
    { looked = new Map(), unknown = new Set(), read, via = {} }: {
      looked?: ReadonlyMap<string, string>
      unknown?: ReadonlySet<string>
      read?: ReadonlySet<string>
      via?: Record<string, PrLinkVia>
    } = {},
  ): void {
    const pulls = { ...found }
    const opened: PrLinked[] = []
    const closed: PrClosed[] = []
    for (const project of this.#ctx.projects.list()) {
      for (const worktree of this.#ctx.worktrees.list(project.id)) {
        const branch = looked.get(worktree.id)
        if ((read && !read.has(worktree.id)) || (branch != null && branch !== worktree.branch)) {
          if (this.#pulls[worktree.id]) pulls[worktree.id] = this.#pulls[worktree.id]!
          else delete pulls[worktree.id]
        }
        const pr = pulls[worktree.id]
        const before = this.#pulls[worktree.id]
        if (pr && before?.number === pr.number && isOpen(before) && !isOpen(pr)) closed.push({ worktreeId: worktree.id, pr: repoPullRef(pr), merged: pr.state === 'merged' })
        const followed = this.#followed.get(worktree.id)
        if (followed != null && branch === followed && followed === worktree.branch) this.#followed.delete(worktree.id)
        if (!pr && unknown.has(worktree.id)) continue
        const number = pr?.number ?? null
        if (worktree.prNumber === number) continue
        this.#ctx.worktrees.update(worktree.id, { prNumber: number })
        if (worktree.prNumber != null || !pr || !isOpen(pr) || this.#announced.get(worktree.id) === pr.number) continue
        this.#announced.set(worktree.id, pr.number)
        const how = via[worktree.id] ?? (followed === pr.headBranch ? 'follow' : 'found')
        opened.push({ worktreeId: worktree.id, pr: repoPullRef(pr), via: how })
      }
    }
    const moved = JSON.stringify(pulls) !== JSON.stringify(this.#pulls)
    this.#pulls = pulls
    const next = Object.fromEntries(Object.entries(pulls).map(([worktreeId, pr]) => [worktreeId, this.public(pr)]))
    const shown = JSON.stringify(next) !== JSON.stringify(this.#links)
    if (shown) this.#links = next
    if (moved || shown) this.#save()
    if (shown) this.#ctx.events.publish('github:prs', next)
    for (const linked of opened) this.#ctx.events.publish('github:pr-linked', linked satisfies PrLinked)
    for (const ended of closed) this.#ctx.events.publish('github:pr-closed', ended satisfies PrClosed)
  }
}
