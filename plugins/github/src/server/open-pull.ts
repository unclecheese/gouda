import { isReview } from '@gouda/core/grouping.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { badRequest, HttpError } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { OpenedPull, OpenPullInput, ReviewOpened } from '../contract.ts'
import type { CheckoutOptions } from './checkout.ts'
import { repoPullRef, type PrLinks } from './pr-sync.ts'

const REPO = /^[\w.-]+\/[\w.-]+$/

export type OpenPullDeps = {
  ctx: ServiceContext
  links: PrLinks
  pullWorktree(projectId: string, number: number, options: CheckoutOptions): Promise<{ worktree: Worktree; created: boolean }>
}

function inputOf(given: unknown): OpenPullInput {
  const body = (given && typeof given === 'object' ? given : {}) as Record<string, unknown>
  if (typeof body.repo !== 'string' || !REPO.test(body.repo)) throw badRequest('bad_repo', 'That is not a GitHub repository, as owner/name.')
  if (typeof body.number !== 'number' || !Number.isInteger(body.number) || body.number <= 0) throw badRequest('bad_number', 'That is not a pull request number.')
  return { repo: body.repo, number: body.number, projectId: typeof body.projectId === 'string' ? body.projectId : null, fork: body.fork === true }
}

/** Finds or checks out the worktree for a pull request named by its repo, as `OpenPullInput` says. */
export async function openPull(deps: OpenPullDeps, given: unknown): Promise<OpenedPull> {
  const input = inputOf(given)
  const repo = input.repo.toLowerCase()
  const projects = deps.ctx.projects.list().filter((project) => project.githubRepo?.toLowerCase() === repo)
  if (!projects.length) throw new HttpError(404, 'no_project', `No project in Gouda is ${input.repo}.`)
  projects.sort((a, b) => Number(b.id === input.projectId) - Number(a.id === input.projectId))
  const linked = deps.links.all()
  const held = projects
    .flatMap((project) => deps.ctx.worktrees.list(project.id))
    .find((worktree) => worktree.archivedAt == null && (worktree.prNumber === input.number || linked[worktree.id]?.number === input.number))
  const { worktree, created } = held ? { worktree: held, created: false } : await deps.pullWorktree(projects[0]!.id, input.number, { forks: input.fork })
  if (created) announceReview(deps, worktree)
  return { worktree, created, review: isReview(worktree, deps.links.all()[worktree.id]) }
}

/** Announces `github:review-opened` for a worktree a person just checked out, once it's ready, when it's someone else's pull request. */
export function announceReview({ ctx, links }: Pick<OpenPullDeps, 'ctx' | 'links'>, worktree: Worktree): void {
  const pr = links.pulls()[worktree.id]
  if (!pr || !isReview(worktree, links.all()[worktree.id])) return
  void ctx.worktreeOps.provisioned(worktree.id).then((done) => {
    if (done.status === 'ready') ctx.events.publish('github:review-opened', { worktreeId: worktree.id, pr: repoPullRef(pr) } satisfies ReviewOpened)
  })
}
