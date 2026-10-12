import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import { needsPush, type PullRequest } from '@gouda/protocol/domain.ts'
import type { Git } from '@gouda/server/git.ts'
import { badRequest, conflict, HttpError } from '@gouda/server/http.ts'
import { pushWorktree } from '@gouda/server/push.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { CandidateCommit, CreatePullInput, PullCandidate } from '../contract.ts'
import type { GitHubClient } from './client.ts'
import { noGitHubRepo } from './errors.ts'
import { discoveredPull, publicPull, pushRepos, sameRepo, type PrLinks } from './pr-sync.ts'

const MAX_COMMITS = 100

/** The commits on HEAD that `base` doesn't have, oldest first, read against the base remote's copy of it when there is one. */
async function commitsNotOn(git: Git, cwd: string, base: string, remote: string): Promise<CandidateCommit[]> {
  const ref = await git.baseRef(cwd, base, remote)
  if (!ref) return []
  const out = await git.run(cwd, ['log', `--max-count=${MAX_COMMITS}`, '--format=%H%x1f%s%x1f%b%x1e', `${ref}..HEAD`])
  return out.split('\x1e').map((record) => record.trim()).filter(Boolean).reverse().map((record) => {
    const [sha = '', subject = '', body = ''] = record.split('\x1f')
    return { sha, subject, body: body.trim() }
  })
}

/** The branch a pull request from the worktree goes into: `base` when it names one, the project's default branch otherwise. */
export function pullBase(ctx: ServiceContext, worktreeId: string, base?: unknown): string {
  if (typeof base !== 'string' || !base) return ctx.projects.get(ctx.worktrees.get(worktreeId).projectId).defaultBranch
  if (!isSafeBranchName(base)) throw badRequest('unsafe_branch', `"${base}" isn't a safe base branch.`)
  return base
}

/** What the worktree's branch would open as a pull request into `base`, the project's default branch unless named. */
export async function pullCandidate(ctx: ServiceContext, worktreeId: string, base?: string): Promise<PullCandidate> {
  const into = pullBase(ctx, worktreeId, base)
  const worktree = ctx.worktrees.get(worktreeId)
  const status = await ctx.gitStatus.status(worktree.id)
  return {
    head: status.branch,
    base: into,
    needsPush: needsPush(status),
    commits: status.branch ? await commitsNotOn(ctx.git, worktree.path, into, ctx.projects.get(worktree.projectId).baseRemote) : [],
  }
}

/** What opening or checking out a worktree's pull request takes. */
export type WorktreePullDeps = { ctx: ServiceContext; client: GitHubClient; token(): Promise<string>; links: PrLinks }

/**
 * Opens a pull request from the worktree's branch, pushing it first when its push remote doesn't have all
 * of it, and links it to the worktree straight away. A branch that pushes to a fork goes in as `owner:branch`.
 * When GitHub turns it down because one is already open from the branch, that one is linked and GitHub's
 * words still come back.
 */
export async function createWorktreePull(deps: WorktreePullDeps, worktreeId: string, input: CreatePullInput): Promise<PullRequest> {
  const { ctx, client, links } = deps
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title) throw badRequest('empty_title', 'A pull request needs a title.')
  const base = pullBase(ctx, worktreeId, input.base)
  const worktree = ctx.worktrees.get(worktreeId)
  const project = ctx.projects.get(worktree.projectId)
  const repo = project.githubRepo
  if (!repo) throw noGitHubRepo()
  if (links.all()[worktree.id]) throw conflict('pull_linked', 'This worktree already has a pull request.')
  const token = await deps.token()
  const status = await ctx.gitStatus.status(worktree.id)
  if (!status.branch) throw conflict('detached_head', 'Check out a branch to open a pull request from it.')
  const branch = status.branch
  const from = (await pushRepos(ctx.git, project, [branch])).get(branch)
  if (!from) {
    const remote = await ctx.git.pushRemote(worktree.path, branch)
    throw conflict('push_remote_not_github', `This branch pushes to ${remote}, which isn’t on GitHub, so a pull request can’t be opened from it. Push it to a GitHub remote first.`)
  }
  if (needsPush(status)) {
    await pushWorktree(ctx, worktree)
    void ctx.gitStatus.refresh(worktree)
  }
  const head = sameRepo(from, repo) ? branch : `${from.split('/')[0]}:${branch}`
  const body = typeof input.body === 'string' ? input.body : ''
  const pr = await client.createPull(token, repo, { head, base, title, body, draft: input.draft === true }).catch(async (error: unknown) => {
    if (error instanceof HttpError && error.code === 'pull_rejected') {
      const open = discoveredPull(await client.openPullsFor(token, repo, branch, from).catch(() => []), repo, branch, from)
      if (open) links.link(worktree.id, open)
    }
    throw error
  })
  links.link(worktree.id, pr, 'opened')
  return publicPull(pr)
}
