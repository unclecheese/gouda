import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { GitError, remoteFailure, type Git } from '@gouda/server/git.ts'
import { badRequest, conflict, HttpError } from '@gouda/server/http.ts'
import { REMOTE_MESSAGES } from '@gouda/server/push.ts'
import type { WorktreePullDeps } from './create-pull.ts'
import { noGitHubRepo } from './errors.ts'
import { remoteRepos } from './pr-sync.ts'

/**
 * Checks pull request `number` out into a new worktree on its head branch, fetched first from the remote its head repo
 * is, marked as made from it and linked to it straight away. The branch tracks and pushes back to that remote. A pull
 * request from a fork none of the remotes is checks out onto `pr/<number>` from the head GitHub keeps for it on the base
 * remote, read-only, since nothing can push back to the fork. With `forks` false, one is refused as `pull_from_fork`.
 */
export async function checkoutPull(deps: WorktreePullDeps, projectId: string, number: number, options: CheckoutOptions = {}): Promise<Worktree> {
  const { ctx, client, links } = deps
  if (!Number.isInteger(number) || number <= 0) throw badRequest('bad_number', 'That is not a pull request number.')
  const project = ctx.projects.get(projectId)
  const repo = project.githubRepo
  if (!repo) throw noGitHubRepo()
  const pr = await client.pull(await deps.token(), repo, number)
  const head = pr.headRepo ? (await remoteRepos(ctx.git, project)).get(pr.headRepo.toLowerCase()) : undefined
  const fork = head == null
  if (fork && options.forks === false) {
    throw conflict('pull_from_fork', `#${number} comes from a fork, so checking it out brings in code from outside ${repo}.`, { title: pr.title, author: pr.author })
  }
  const branch = fork ? `pr/${number}` : pr.headBranch
  const held = ctx.worktrees.list(project.id).find((w) => w.archivedAt == null && (w.prNumber === number || w.branch === branch))
  if (held) throw conflict('pull_checked_out', `#${number} is already checked out in ${held.name}.`, { worktreeId: held.id })
  if (!isSafeBranchName(branch)) throw conflict('bad_branch', `"${branch}" isn't a branch name Gouda can check out.`)
  if (head == null) {
    const remote = project.baseRemote
    const fetched = await fetching(remote, `#${number}`, () => ctx.git.fetchPull(project.repoPath, number, remote))
    await catchUp(ctx.git, project.repoPath, { branch, fetched, from: `#${number}’s head`, track: false }, number)
  } else {
    await fetching(head, branch, () => ctx.git.fetchBranch(project.repoPath, branch, head))
    await catchUp(ctx.git, project.repoPath, { branch, fetched: `refs/remotes/${head}/${branch}`, from: `${head}’s`, track: true }, number)
    await ctx.git.setPushRemote(project.repoPath, branch, head)
  }
  const worktree = await ctx.worktreeOps.create(project.id, { kind: 'branch', branch }, { origin: fork ? { kind: 'pull', number, fork } : { kind: 'pull', number } })
  links.link(worktree.id, pr, 'checkout')
  return ctx.worktrees.get(worktree.id)
}

/** The live worktree with pull request `number`, or its head branch, or else one checked out for it, and whether it's new. */
export async function pullWorktree(deps: WorktreePullDeps, projectId: string, number: number, options: CheckoutOptions = {}): Promise<{ worktree: Worktree; created: boolean }> {
  const held = deps.ctx.worktrees.list(projectId).find((worktree) => worktree.archivedAt == null && worktree.prNumber === number)
  if (held) return { worktree: held, created: false }
  try {
    return { worktree: await checkoutPull(deps, projectId, number, options), created: true }
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== 'pull_checked_out') throw error
    return { worktree: deps.ctx.worktrees.get(error.details.worktreeId as string), created: false }
  }
}

export type CheckoutOptions = { forks?: boolean }

/** Runs a fetch of `what` from `remote`, failing as a 409 that names why. */
async function fetching<T>(remote: string, what: string, fetch: () => Promise<T>): Promise<T> {
  try {
    return await fetch()
  } catch (error) {
    if (!(error instanceof GitError)) throw error
    const reason = remoteFailure(error.stderr)
    throw reason
      ? conflict(`fetch_${reason}`, REMOTE_MESSAGES[reason])
      : conflict('fetch_failed', `Couldn't fetch ${what} from ${remote}. ${error.stderr.trim()}`.trim())
  }
}

/**
 * Brings a local `branch` that's behind the `fetched` ref, which `from` names, up to it, refusing one with commits of
 * its own, and makes it when there's none, with `track` tracking that remote's copy so another's is never picked.
 */
async function catchUp(git: Git, repoPath: string, { branch, fetched, from, track }: { branch: string; fetched: string; from: string; track: boolean }, number: number): Promise<void> {
  const local = await git.tryRun(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (local == null) {
    await git.run(repoPath, ['branch', '--quiet', track ? '--track' : '--no-track', branch, fetched])
    return
  }
  if ((await git.tryRun(repoPath, ['merge-base', '--is-ancestor', local, fetched])) == null) {
    throw conflict('branch_diverged', `Your ${branch} branch has commits ${from} doesn’t, so #${number} can’t be checked out over it. Rename or reset it first.`)
  }
  await git.run(repoPath, ['update-ref', `refs/heads/${branch}`, fetched, local])
}
