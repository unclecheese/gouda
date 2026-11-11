import type { ChecksSettled, PrClosed, PrConflicted, PrLinked, PullWatch, ReviewOpened, ReviewRequested } from '@gouda/plugin-github/contract.ts'
import { isProjectFolder, type Project, type Worktree, type WorktreeCreated, type WorktreeOrigin } from '@gouda/protocol/domain.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import type { JsonValue, LoadedWorkflow, WorkflowListing, WorkflowScheduleState, WorkflowTrigger, WorkflowTriggerOn, WorkflowTriggers, WorkflowTriggersChanged } from '../../contract.ts'
import { resolveWorkflowInputs } from '../definition.ts'
import type { WorkflowRunner } from '../runs/runner.ts'
import type { WorkflowGraph } from '../store.ts'
import { workflowTree } from '../tree.ts'
import { branchMatches, pullMatches, triggerId, triggerInputs } from './definition.ts'
import { triggerKey, type ScheduleKey, type TriggerFire, type TriggerStore } from './store.ts'

/** Something that happened in a worktree that a trigger may start a run for. `subject` is what it fires for at most once. */
export type TriggerEvent = { on: WorkflowTriggerOn; worktreeId: string; subject: string; cause: string; event: JsonValue }

/** Whether a person made the worktree, rather than a workflow or a schedule. */
const personMade = (origin: WorktreeOrigin | null | undefined) => origin?.kind !== 'workflow' && origin?.kind !== 'schedule'

/** The bus events triggers listen for. Each reads its payload, with the worktree it names, as the trigger event it is, or null when it isn't one. */
const SOURCES: Record<string, (payload: never, worktree: Worktree) => TriggerEvent | null> = {
  // A pull request a branch switch or a checkout brings was opened before, not just now.
  'github:pr-linked': ({ worktreeId, pr, via }: PrLinked) => via === 'opened' || via === 'found'
    ? { on: 'pr-opened', worktreeId, subject: String(pr.number), cause: `PR #${pr.number} opened`, event: { pr } }
    : null,
  'github:pr-closed': ({ worktreeId, pr, merged }: PrClosed) =>
    ({ on: merged ? 'pr-merged' : 'pr-closed', worktreeId, subject: String(pr.number), cause: `PR #${pr.number} ${merged ? 'merged' : 'closed'}`, event: { pr } }),
  'github:checks-settled': ({ worktreeId, pr, headSha, state, failing }: ChecksSettled) =>
    state === 'red' ? { on: 'checks-failed', worktreeId, subject: headSha, cause: `checks failed on #${pr.number}`, event: { pr, failing } } : null,
  'github:pr-conflicted': ({ worktreeId, pr, headSha }: PrConflicted) => ({ on: 'pr-conflicted', worktreeId, subject: headSha, cause: `#${pr.number} conflicts with ${pr.base ?? 'its base'}`, event: { pr } }),
  'github:review-opened': ({ worktreeId, pr }: ReviewOpened) => ({ on: 'review-opened', worktreeId, subject: String(pr.number), cause: `#${pr.number} opened to review`, event: { pr } }),
  // A worktree a workflow or a schedule made is left alone, so fan-out can't set off more workflows.
  'worktrees:created': ({ worktreeId, origin, base }: WorktreeCreated, { name, branch }: Worktree) =>
    personMade(origin)
      ? { on: 'worktree-created', worktreeId, subject: worktreeId, cause: `${name} created`, event: { worktree: { name, branch, base } } }
      : null,
}

/** The triggers that run a workflow as the project's default branch has it, rather than as the worktree's branch does. */
const FROM_DEFAULT_BRANCH: ReadonlySet<WorkflowTriggerOn> = new Set(['schedule', 'review-requested', 'review-opened'])

/** The triggers that wait on a worktree's pull request being watched. */
const WATCHED: ReadonlySet<WorkflowTriggerOn> = new Set(['checks-failed', 'pr-conflicted'])

// After any of these, a different set of worktrees may have a pull request a trigger waits on.
const REWATCH = new Set(['workflows:triggers-changed', 'projects:changed', 'worktrees:changed', 'github:prs', 'git:status'])

export type TriggerServiceOptions = {
  ctx: Pick<ServiceContext, 'projects' | 'worktrees' | 'events'>
  store: TriggerStore
  runner: WorkflowRunner
  checks?: PullWatch
  /** The workflows a checkout can run. */
  listing(path: string): WorkflowListing
  /** Why each of a workflow's steps, and its child workflows' steps, can't run on this service. */
  unavailable(workflow: LoadedWorkflow, graph: WorkflowGraph): string[]
  /** The workflows schedules run from: those the project's default branch has committed, with the personal ones. */
  scheduled?(project: Project): Promise<WorkflowListing>
  /** Where a schedule trigger stands. `on` says whether it's switched on in a project that isn't paused, and `onDefaultBranch` whether the default branch has it. */
  schedule?(key: ScheduleKey, trigger: WorkflowTrigger, on: boolean, onDefaultBranch: boolean): WorkflowScheduleState | undefined
  /** The ready worktree with a project's pull request, checked out first when none has it. Without it, review requests start nothing. */
  pullWorktree?(projectId: string, number: number): Promise<Worktree>
}

/**
 * Starts the runs triggers ask for. A trigger fires only while it is switched on for the project and
 * the project isn't paused, on a matching branch, when the workflow has no live run in the worktree,
 * and hasn't fired for the same subject before. One whose workflow can't run, or whose inputs can't
 * be filled, says so and counts as fired.
 */
export class TriggerService {
  readonly #options: TriggerServiceOptions
  readonly #watching = new Map<string, () => void>()
  #rewatch: ReturnType<typeof setTimeout> | null = null

  constructor(options: TriggerServiceOptions) {
    this.#options = options
  }

  /**
   * Listens for the events triggers fire on, and watches the pull requests they wait on, looking again before
   * each poll, since nothing says when a workflow file changes. Returns the way to stop.
   */
  listen(): () => void {
    const { checks } = this.#options
    const off = this.#options.ctx.events.subscribe((channel, payload) => {
      const source = SOURCES[channel]
      const event = source && this.#read(source, payload as { worktreeId: string })
      if (event) this.fire(event).catch((error: unknown) => console.error(error))
      if (channel === 'github:review-requested') this.reviewRequested(payload as ReviewRequested).catch((error: unknown) => console.error(error))
      if (REWATCH.has(channel)) this.#scheduleWatch()
    })
    const offPoll = checks?.onPullPoll(() => this.#refreshWatch(checks))
    this.#scheduleWatch()
    return () => {
      off()
      offPoll?.()
      if (this.#rewatch) clearTimeout(this.#rewatch)
      for (const unwatch of this.#watching.values()) unwatch()
      this.#watching.clear()
    }
  }

  #read(source: (payload: never, worktree: Worktree) => TriggerEvent | null, payload: { worktreeId: string }): TriggerEvent | null {
    let worktree: Worktree
    try {
      worktree = this.#options.ctx.worktrees.get(payload.worktreeId)
    } catch {
      return null
    }
    return source(payload as never, worktree)
  }

  #scheduleWatch(): void {
    const { checks } = this.#options
    if (!checks || this.#rewatch) return
    this.#rewatch = setTimeout(() => {
      this.#rewatch = null
      this.#refreshWatch(checks)
    }, 0)
  }

  #refreshWatch(checks: PullWatch): void {
    try {
      this.#watchPulls(checks)
    } catch (error) {
      console.error(error)
    }
  }

  /**
   * Watches the pull request of each live, linked worktree with a switched-on `checks-failed` or `pr-conflicted`
   * trigger for its branch, in a project that isn't paused.
   */
  #watchPulls(checks: PullWatch): void {
    const { ctx, store, listing } = this.#options
    const wanted = new Set<string>()
    for (const project of ctx.projects.list()) {
      const enabled = store.enabled(project.id)
      if (!enabled.size || store.paused(project.id)) continue
      for (const worktree of ctx.worktrees.list(project.id)) {
        if (worktree.archivedAt != null || worktree.prNumber == null) continue
        const waits = listing(worktree.path).workflows.some((workflow) => (workflow.triggers ?? []).some((trigger) =>
          WATCHED.has(trigger.on) && enabled.has(triggerKey(workflow.id, triggerId(trigger))) && branchMatches(trigger, worktree.branch)))
        if (waits) wanted.add(worktree.id)
      }
    }
    for (const [worktreeId, unwatch] of this.#watching) {
      if (wanted.has(worktreeId)) continue
      unwatch()
      this.#watching.delete(worktreeId)
    }
    for (const worktreeId of wanted) if (!this.#watching.has(worktreeId)) this.#watching.set(worktreeId, checks.watchPull(worktreeId))
  }

  async fire(event: TriggerEvent): Promise<void> {
    const { ctx, store, runner, listing, scheduled } = this.#options
    await runner.reconciled
    let worktree: Worktree
    try {
      worktree = ctx.worktrees.get(event.worktreeId)
    } catch {
      return
    }
    if (worktree.archivedAt != null || worktree.provisioning || store.paused(worktree.projectId)) return
    const enabled = store.enabled(worktree.projectId)
    const loaded = FROM_DEFAULT_BRANCH.has(event.on) ? await scheduled?.(ctx.projects.get(worktree.projectId)) : listing(worktree.path)
    if (!loaded) return
    for (const workflow of loaded.workflows) {
      const { graph } = workflowTree(workflow, loaded)
      for (const trigger of workflow.triggers ?? []) {
        const id = triggerId(trigger)
        if (trigger.on !== event.on || !enabled.has(triggerKey(workflow.id, id)) || !branchMatches(trigger, worktree.branch) || !pullMatches(trigger, event.event)) continue
        const live = runner.state.liveRuns().some((run) => run.worktreeId === worktree.id && run.workflowId === workflow.id)
        const fire = { workflowId: workflow.id, worktreeId: worktree.id, triggerId: id, subject: event.subject }
        if (live || store.hasFired(fire)) continue
        this.#start(worktree.id, workflow, graph, trigger, fire, event)
      }
    }
  }

  /**
   * Starts the runs a review request asks for, in each project of the pull request's repo that isn't paused: in the
   * worktree with the pull request, checked out first when none has it. Workflows run as the default branch has them,
   * with the personal ones, never as the pull request's branch does, since whoever opened it wrote that. A pull
   * request from a fork starts nothing: checking it out runs the project's post-create command on a stranger's code.
   * Each trigger fires once for each head commit it's asked on, kept against the project, as a schedule's slots are.
   */
  async reviewRequested({ repo, pr, fork }: ReviewRequested): Promise<void> {
    const { ctx, store, runner, scheduled, pullWorktree } = this.#options
    if (!scheduled || !pullWorktree) return
    await runner.reconciled
    const subject = `${pr.number}@${pr.headSha ?? ''}`
    const event = { on: 'review-requested' as const, cause: `review requested on #${pr.number}`, event: { pr } }
    for (const project of ctx.projects.list()) {
      if (project.githubRepo?.toLowerCase() !== repo || store.paused(project.id)) continue
      const enabled = store.enabled(project.id)
      if (!enabled.size) continue
      const loaded = await scheduled(project)
      const due = loaded.workflows.flatMap((workflow) => (workflow.triggers ?? []).flatMap((trigger) => {
        const id = triggerId(trigger)
        const fire = { workflowId: workflow.id, worktreeId: project.id, triggerId: id, subject }
        const wanted = trigger.on === 'review-requested' && enabled.has(triggerKey(workflow.id, id)) && branchMatches(trigger, pr.head ?? '')
          && pullMatches(trigger, event.event) && !store.hasFired(fire)
        return wanted ? [{ workflow, trigger, fire }] : []
      }))
      if (!due.length) continue
      for (const { fire } of due) store.recordFire(fire, null)
      const primary = ctx.worktrees.list(project.id).find(isProjectFolder)
      const skipAll = (reason: string) => {
        for (const { workflow } of due) if (primary) runner.state.notify({ worktreeId: primary.id, workflowId: workflow.id, kind: 'trigger-skipped', message: `${workflow.name} wasn't started: ${reason}` })
      }
      if (fork) {
        skipAll(`#${pr.number} comes from a fork, so it isn’t checked out on its own. Check it out to run it there.`)
        continue
      }
      let worktree: Worktree
      try {
        worktree = await pullWorktree(project.id, pr.number)
      } catch (error) {
        skipAll(`#${pr.number} couldn’t be checked out: ${messageOf(error)}`)
        continue
      }
      for (const { workflow, trigger, fire } of due) {
        if (runner.state.liveRuns().some((run) => run.worktreeId === worktree.id && run.workflowId === workflow.id)) {
          runner.state.notify({ worktreeId: worktree.id, workflowId: workflow.id, kind: 'trigger-skipped', message: `${workflow.name} wasn't started: it's already running in ${worktree.name}.` })
          continue
        }
        this.#start(worktree.id, workflow, workflowTree(workflow, loaded).graph, trigger, fire, event)
      }
    }
  }

  /** Starts a trigger's run in the worktree, or says why it couldn't. Either way it has fired for its subject. */
  #start(worktreeId: string, workflow: LoadedWorkflow, graph: WorkflowGraph, trigger: WorkflowTrigger, fire: TriggerFire, event: Pick<TriggerEvent, 'on' | 'cause' | 'event'>): void {
    const { store, runner, unavailable } = this.#options
    const skip = (reason: string) => {
      store.recordFire(fire, null)
      runner.state.notify({ worktreeId, workflowId: workflow.id, kind: 'trigger-skipped', message: `${workflow.name} wasn't started: ${reason}` })
    }
    const problems = unavailable(workflow, graph)
    if (problems.length) return skip(problems.join(' '))
    let inputs
    try {
      inputs = resolveWorkflowInputs(workflow, triggerInputs(trigger, event.event))
    } catch (error) {
      return skip(messageOf(error, 'its inputs could not be filled.').split('\n').join('; '))
    }
    const runId = runner.start(worktreeId, workflow, inputs, { graph, trigger: { triggerId: fire.triggerId, on: event.on, cause: event.cause, event: event.event } })
    store.recordFire(fire, runId)
    runner.state.notify({ worktreeId, runId, kind: 'triggered', message: `${workflow.name} started: ${event.cause}` })
  }

  /**
   * The worktree's workflows' triggers, with the project's switches, why any workflow can't run, and where
   * each schedule stands. A schedule the default branch doesn't have won't run, so it has no next time.
   */
  async triggers(worktree: Worktree): Promise<WorkflowTriggers> {
    const { ctx, store, listing, unavailable, scheduled, schedule } = this.#options
    const project = ctx.projects.get(worktree.projectId)
    const loaded = listing(worktree.path)
    const committed = loaded.workflows.some((workflow) => workflow.triggers?.some((trigger) => FROM_DEFAULT_BRANCH.has(trigger.on))) ? await scheduled?.(project) : undefined
    const onDefaultBranch = (workflowId: string, id: string) => committed?.workflows.some((workflow) =>
      workflow.id === workflowId && workflow.triggers?.some((trigger) => FROM_DEFAULT_BRANCH.has(trigger.on) && triggerId(trigger) === id)) ?? false
    const enabled = store.enabled(worktree.projectId)
    const paused = store.paused(worktree.projectId)
    return {
      paused,
      triggers: loaded.workflows.flatMap((workflow) => {
        const problem = unavailable(workflow, workflowTree(workflow, loaded).graph).join('\n') || null
        return (workflow.triggers ?? []).map((trigger) => {
          const id = triggerId(trigger)
          const on = enabled.has(triggerKey(workflow.id, id))
          const standing = trigger.on === 'schedule'
            ? schedule?.({ projectId: worktree.projectId, workflowId: workflow.id, triggerId: id }, trigger, on && !paused, onDefaultBranch(workflow.id, id))
            : undefined
          return {
            workflowId: workflow.id,
            triggerId: id,
            on: trigger.on,
            branches: trigger.branches ?? [],
            enabled: on,
            problem,
            ...(standing ? { schedule: standing } : {}),
            ...(trigger.on !== 'schedule' && FROM_DEFAULT_BRANCH.has(trigger.on) ? { runsFrom: { branch: project.defaultBranch, there: onDefaultBranch(workflow.id, id) } } : {}),
          }
        })
      }),
    }
  }

  /** Says the project's switches changed, for the renderer and anything that depends on which triggers are on. */
  changed(projectId: string): void {
    this.#options.ctx.events.publish('workflows:triggers-changed', { projectId } satisfies WorkflowTriggersChanged)
  }
}
