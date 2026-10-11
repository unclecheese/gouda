import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { GitError, remoteFailure, type Git } from '@gouda/server/git.ts'
import { badRequest, conflict } from '@gouda/server/http.ts'
import { REMOTE_MESSAGES } from '@gouda/server/push.ts'
import type { CreatePullDeps } from './create-pull.ts'
import { ownPull } from './pr-sync.ts'

/**
 * Checks pull request `number` out into a new worktree on its head branch, fetched from origin first,
 * marked as made from it and linked to it straight away. A fork's pull request is refused, since
 * origin has neither its branch nor a way to push back to it.
 */
export async function checkoutPull(deps: CreatePullDeps, projectId: string, number: number): Promise<Worktree> {
  const { ctx, client, links } = deps
  if (!Number.isInteger(number) || number <= 0) throw badRequest('bad_number', 'That is not a pull request number.')
  const project = ctx.projects.get(projectId)
  const repo = project.githubRepo
  if (!repo) throw conflict('no_github_repo', "This project's origin isn't on GitHub.")
  const pr = await client.pull(await deps.token(), repo, number)
  if (!ownPull(pr, repo)) throw conflict('fork_pull', `#${number} comes from a fork, so Gouda can only show it here.`)
  const branch = pr.headBranch
  const held = ctx.worktrees.list(project.id).find((w) => w.archivedAt == null && (w.prNumber === number || w.branch === branch))
  if (held) throw conflict('pull_checked_out', `#${number} is already checked out in ${held.name}.`, { worktreeId: held.id })
  if (!isSafeBranchName(branch)) throw conflict('bad_branch', `"${branch}" isn't a branch name Gouda can check out.`)
  try {
    await ctx.git.fetchBranch(project.repoPath, branch)
  } catch (error) {
    if (!(error instanceof GitError)) throw error
    const reason = remoteFailure(error.stderr)
    throw reason
      ? conflict(`fetch_${reason}`, REMOTE_MESSAGES[reason])
      : conflict('fetch_failed', `Couldn't fetch ${branch} from origin. ${error.stderr.trim()}`.trim())
  }
  await catchUp(ctx.git, project.repoPath, branch, number)
  const worktree = await ctx.worktreeOps.create(project.id, { kind: 'branch', branch }, { origin: { kind: 'pull', number } })
  links.link(worktree.id, pr, 'checkout')
  return ctx.worktrees.get(worktree.id)
}

/** Brings a local `branch` that's behind origin's fetched copy up to it, refusing one with commits of its own. */
async function catchUp(git: Git, repoPath: string, branch: string, number: number): Promise<void> {
  const local = await git.tryRun(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (local == null) return
  const fetched = `refs/remotes/origin/${branch}`
  if ((await git.tryRun(repoPath, ['merge-base', '--is-ancestor', local, fetched])) == null) {
    throw conflict('branch_diverged', `Your ${branch} branch has commits origin’s doesn’t, so #${number} can’t be checked out over it. Rename or reset it first.`)
  }
  await git.run(repoPath, ['update-ref', `refs/heads/${branch}`, fetched, local])
}
