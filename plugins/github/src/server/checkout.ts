import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { GitError, remoteFailure, type Git } from '@gouda/server/git.ts'
import { badRequest, conflict } from '@gouda/server/http.ts'
import { REMOTE_MESSAGES } from '@gouda/server/push.ts'
import type { WorktreePullDeps } from './create-pull.ts'
import { noGitHubRepo } from './errors.ts'
import { ownPull } from './pr-sync.ts'

/**
 * Checks pull request `number` out into a new worktree on its head branch, fetched from the base remote first,
 * marked as made from it and linked to it straight away. The branch pushes back to the base remote. A fork's pull
 * request checks out onto `pr/<number>` from the head GitHub keeps for it on the base remote, read-only, since
 * nothing can push back to the fork.
 */
export async function checkoutPull(deps: WorktreePullDeps, projectId: string, number: number): Promise<Worktree> {
  const { ctx, client, links } = deps
  if (!Number.isInteger(number) || number <= 0) throw badRequest('bad_number', 'That is not a pull request number.')
  const project = ctx.projects.get(projectId)
  const repo = project.githubRepo
  if (!repo) throw noGitHubRepo()
  const pr = await client.pull(await deps.token(), repo, number)
  const fork = !ownPull(pr, repo)
  const branch = fork ? `pr/${number}` : pr.headBranch
  const held = ctx.worktrees.list(project.id).find((w) => w.archivedAt == null && (w.prNumber === number || w.branch === branch))
  if (held) throw conflict('pull_checked_out', `#${number} is already checked out in ${held.name}.`, { worktreeId: held.id })
  if (!isSafeBranchName(branch)) throw conflict('bad_branch', `"${branch}" isn't a branch name Gouda can check out.`)
  const remote = project.baseRemote
  if (fork) {
    const fetched = await fetching(remote, `#${number}`, () => ctx.git.fetchPull(project.repoPath, number, remote))
    await catchUp(ctx.git, project.repoPath, { branch, fetched, from: `#${number}’s head`, track: false }, number)
  } else {
    await fetching(remote, branch, () => ctx.git.fetchBranch(project.repoPath, branch, remote))
    await catchUp(ctx.git, project.repoPath, { branch, fetched: `refs/remotes/${remote}/${branch}`, from: `${remote}’s`, track: true }, number)
    if ((await ctx.git.pushRemote(project.repoPath, branch)) !== remote) await ctx.git.run(project.repoPath, ['config', `branch.${branch}.pushRemote`, remote])
  }
  const worktree = await ctx.worktreeOps.create(project.id, { kind: 'branch', branch }, { origin: fork ? { kind: 'pull', number, fork } : { kind: 'pull', number } })
  links.link(worktree.id, pr, 'checkout')
  return ctx.worktrees.get(worktree.id)
}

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
