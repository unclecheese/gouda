import type { GitStatus, PullRequest } from '@gouda/protocol/domain.ts'
import type { Git } from '@gouda/server/git.ts'
import { badRequest, conflict } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { pushWorktree } from '@gouda/plugin-changes/server/push.ts'
import type { CandidateCommit, CreatePullInput, PullCandidate } from '../contract.ts'
import type { GitHubClient } from './client.ts'
import { publicPull, type PrLinks } from './pr-sync.ts'

const MAX_COMMITS = 100

/** The commits on HEAD that `base` doesn't have, oldest first, read against origin's copy of it when there is one. */
async function commitsNotOn(git: Git, cwd: string, base: string): Promise<CandidateCommit[]> {
  for (const ref of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
    if (!(await git.tryRun(cwd, ['rev-parse', '--verify', '--quiet', ref]))) continue
    const out = await git.run(cwd, ['log', `--max-count=${MAX_COMMITS}`, '--format=%H%x1f%s%x1f%b%x1e', `${ref}..HEAD`])
    return out.split('\x1e').map((record) => record.trim()).filter(Boolean).reverse().map((record) => {
      const [sha = '', subject = '', body = ''] = record.split('\x1f')
      return { sha, subject, body: body.trim() }
    })
  }
  return []
}

const needsPush = (status: GitStatus) => status.upstream == null || status.ahead > 0

/** What the worktree's branch would open as a pull request into `base`, the project's default branch unless named. */
export async function pullCandidate(ctx: ServiceContext, worktreeId: string, base?: string): Promise<PullCandidate> {
  const worktree = ctx.worktrees.get(worktreeId)
  const into = base || ctx.projects.get(worktree.projectId).defaultBranch
  const status = await ctx.gitStatus.status(worktree.id)
  return {
    head: status.branch,
    base: into,
    needsPush: needsPush(status),
    commits: status.branch ? await commitsNotOn(ctx.git, worktree.path, into) : [],
  }
}

export type CreatePullDeps = { ctx: ServiceContext; client: GitHubClient; token(): Promise<string>; links: PrLinks }

/**
 * Opens a pull request from the worktree's branch, pushing it first when origin doesn't have all of
 * it, and links it to the worktree straight away.
 */
export async function createWorktreePull(deps: CreatePullDeps, worktreeId: string, input: CreatePullInput): Promise<PullRequest> {
  const { ctx, client, links } = deps
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title) throw badRequest('empty_title', 'A pull request needs a title.')
  const worktree = ctx.worktrees.get(worktreeId)
  const project = ctx.projects.get(worktree.projectId)
  if (!project.githubRepo) throw conflict('no_github_repo', "This project's origin isn't on GitHub.")
  if (links.all()[worktree.id]) throw conflict('pull_linked', 'This worktree already has a pull request.')
  const token = await deps.token()
  const status = await ctx.gitStatus.status(worktree.id)
  if (!status.branch) throw conflict('detached_head', 'Check out a branch to open a pull request from it.')
  if (needsPush(status)) {
    await pushWorktree(ctx, worktree)
    void ctx.gitStatus.refresh(worktree)
  }
  const pr = await client.createPull(token, project.githubRepo, {
    head: status.branch,
    base: (typeof input.base === 'string' && input.base) || project.defaultBranch,
    title,
    body: typeof input.body === 'string' ? input.body : '',
    draft: input.draft === true,
  })
  links.link(worktree.id, pr)
  return publicPull(pr)
}
