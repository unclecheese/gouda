// Steps that work in a worktree of their own: branched from the run's worktree's current branch, made
// through the service's worktree operations, marked as the workflow's, and waited on until it's ready.
import type { Worktree, WorktreeOrigin } from '@gouda/protocol/domain.ts'
import { conflict, HttpError } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { RunPlace } from '../templates.ts'

/** The worktree an isolated step works in, as its output names it. */
export type IsolatedWorktree = { worktreeId: string; branch: string }

/** What a worktree is made for: a run's step, and the For-each item's key. The names title it in the sidebar. */
export type IsolationOwner = { runId: string; runName: string; stepId: string; stepName: string; key: string | null }

/** The owner of a run's step's worktree, `key` naming the For-each item. */
export const ownerOf = (run: { id: string; name: string }, def: { id: string; name: string }, key: string | null = null): IsolationOwner =>
  ({ runId: run.id, runName: run.name, stepId: def.id, stepName: def.name, key })

/** How many taken names a new branch steps past, `-2`, `-3` and on, before giving up. */
const MAX_SUFFIX = 100

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

const madeFor = (origin: WorktreeOrigin | undefined, owner: IsolationOwner): boolean =>
  origin?.kind === 'workflow' && origin.runId === owner.runId && origin.stepId === owner.stepId && (origin.key ?? null) === owner.key

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('The step was stopped.', 'AbortError'))
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export class Isolation {
  readonly #ctx: Pick<ServiceContext, 'git' | 'worktrees' | 'worktreeOps'>

  constructor(ctx: Pick<ServiceContext, 'git' | 'worktrees' | 'worktreeOps'>) {
    this.#ctx = ctx
  }

  /** The worktree and its pull request, as a run's templates read them, or undefined when it's gone. */
  place(worktreeId: string): RunPlace | undefined {
    try {
      const worktree = this.#ctx.worktrees.get(worktreeId)
      return { path: worktree.path, branch: worktree.branch, pr: worktree.prNumber }
    } catch {
      return undefined
    }
  }

  /**
   * The owner's worktree, once it's ready: the one already made for it, unless that was archived or
   * failed to make, else a new one. Throws with the reason when it can't be made, or with an
   * AbortError when the signal stops the wait. The worktree carries on making either way.
   */
  async provide(parentWorktreeId: string, owner: IsolationOwner, signal?: AbortSignal): Promise<IsolatedWorktree> {
    const parent = this.#ctx.worktrees.get(parentWorktreeId)
    const made = this.#ctx.worktrees.list(parent.projectId)
      .findLast((worktree) => worktree.archivedAt == null && worktree.provisioning?.status !== 'failed' && madeFor(worktree.origin, owner))
    const worktree = made ?? await this.#make(parent, owner)
    const provisioned = await abortable(this.#ctx.worktreeOps.provisioned(worktree.id), signal)
    if (provisioned.status === 'failed') throw new Error(`Couldn't make a worktree for it: ${provisioned.error}`)
    return { worktreeId: worktree.id, branch: provisioned.worktree.branch }
  }

  /**
   * The worktree a step names for its child to run in, once it's ready: one of the parent's project's live
   * worktrees. Throws with the reason when it isn't one, or with an AbortError when the signal stops the wait.
   */
  async named(parentWorktreeId: string, worktreeId: string, signal?: AbortSignal): Promise<IsolatedWorktree> {
    const parent = this.#ctx.worktrees.get(parentWorktreeId)
    const worktree = this.#ctx.worktrees.list(parent.projectId).find((each) => each.id === worktreeId)
    if (!worktree) throw new Error(`'${worktreeId}' isn't a worktree in this project.`)
    if (worktree.archivedAt != null) throw new Error(`${worktree.name} is archived.`)
    const provisioned = await abortable(this.#ctx.worktreeOps.provisioned(worktree.id), signal)
    if (provisioned.status === 'failed') throw new Error(`${worktree.name} couldn't be set up: ${provisioned.error}`)
    return { worktreeId: worktree.id, branch: provisioned.worktree.branch }
  }

  /**
   * A new worktree on `<parent branch>-wf-<short run id>-<step id>[-<key>]`, cut from the parent's
   * current branch. A name a branch or another worktree already has takes the next free `-2`, `-3`.
   */
  async #make(parent: Worktree, owner: IsolationOwner): Promise<Worktree> {
    const base = (await this.#ctx.git.currentBranch(parent.path)) ?? parent.branch
    const stem = [base, 'wf', owner.runId.slice(0, 8), slug(owner.stepId), slug(owner.key ?? '')].filter(Boolean).join('-')
    const taken = new Set([...await this.#ctx.git.localBranches(parent.path), ...this.#ctx.worktrees.list(parent.projectId).map((worktree) => worktree.branch)])
    const origin: WorktreeOrigin = { kind: 'workflow', runId: owner.runId, stepId: owner.stepId, ...(owner.key == null ? {} : { key: owner.key }) }
    const name = [`${owner.runName}: ${owner.stepName}`, owner.key].filter((part) => part != null).join(' · ')
    for (let suffix = 1; suffix <= MAX_SUFFIX; suffix++) {
      const branch = suffix === 1 ? stem : `${stem}-${suffix}`
      if (taken.has(branch)) continue
      try {
        return await this.#ctx.worktreeOps.create(parent.projectId, { kind: 'new', name, branch, base }, { origin })
      } catch (error) {
        // Another step took the name between the look and the make.
        if (!(error instanceof HttpError && error.code === 'duplicate_branch')) throw error
      }
    }
    throw new Error(`Every name from ${stem} to ${stem}-${MAX_SUFFIX} is taken.`)
  }

  /** The ready worktrees made for any of these runs' steps that aren't archived, in the project of the worktree they started in. */
  made(worktreeId: string, runIds: ReadonlySet<string>): Worktree[] {
    let projectId
    try {
      projectId = this.#ctx.worktrees.get(worktreeId).projectId
    } catch {
      return []
    }
    return this.#ctx.worktrees.list(projectId).filter((worktree) =>
      worktree.archivedAt == null && !worktree.provisioning && worktree.origin?.kind === 'workflow' && runIds.has(worktree.origin.runId))
  }

  /** Archives the worktrees. Unless `force`, one with uncommitted changes refuses them all, naming each that has some. */
  async archive(worktrees: readonly Worktree[], force: boolean): Promise<void> {
    if (!force) {
      const statuses = await Promise.all(worktrees.map(async (worktree) => ({ worktree, status: await this.#ctx.git.status(worktree.path).catch(() => null) })))
      const dirty = statuses.flatMap(({ worktree, status }) => {
        const changes = status?.dirty ? status.modified + status.untracked : 0
        return changes ? [`${worktree.name} has ${changes} uncommitted ${changes === 1 ? 'change' : 'changes'}`] : []
      })
      if (dirty.length) throw conflict('worktree_dirty', `${dirty.join('; ')}.`)
    }
    for (const worktree of worktrees) await this.#ctx.worktreeOps.archive(worktree.id, { force })
  }
}
