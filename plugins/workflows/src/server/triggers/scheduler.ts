// Runs schedule triggers while the service is up. Each tick compares the clock with when each switched-on
// schedule is next due, so a slot missed while Gouda was closed or asleep is caught up on the next tick.
import type { Project, Worktree, WorktreeOrigin } from '@gouda/protocol/domain.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { cadenceInWords, dueSlot, nextOccurrence, stampInZone, triggerCadence, triggerTimezone, type Cadence } from '../../cadence.ts'
import type { LoadedWorkflow, WorkflowListing, WorkflowTrigger } from '../../contract.ts'
import { resolveWorkflowInputs } from '../definition.ts'
import type { WorkflowRunner } from '../runs/runner.ts'
import type { WorkflowGraph } from '../store.ts'
import { workflowTree } from '../tree.ts'
import { triggerId, triggerInputs } from './definition.ts'
import { triggerKey, type ScheduleKey, type TriggerStore } from './store.ts'

const TICK_MS = 30_000
const FETCH_TIMEOUT_MS = 120_000
/** How many taken names a scheduled worktree steps past, `-2`, `-3` and on, before giving up. */
const MAX_SUFFIX = 100

/** A slot to run: its subject in the ledger, the instant it was due, and whether it catches up on slots missed. */
export type DueSlot = { subject: string; dueAt: number; catchUp: boolean }

export type SchedulerOptions = {
  ctx: Pick<ServiceContext, 'projects' | 'worktrees' | 'worktreeOps' | 'git' | 'events'>
  store: TriggerStore
  runner: WorkflowRunner
  /** The workflows a checkout can run. */
  listing(path: string): WorkflowListing
  /** Why each of a workflow's steps, and its child workflows' steps, can't run on this service. */
  unavailable(workflow: LoadedWorkflow, graph: WorkflowGraph): string[]
  now?: () => number
  /** How often it looks for due slots. */
  tickMs?: number
}

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/**
 * Runs each schedule trigger switched on in a project that isn't paused, reading the workflows the
 * project's primary checkout and the personal folder hold. Each slot is claimed before it runs, so it
 * runs at most once; one overdue by more than a round catches up once and the schedule resumes from
 * now. A schedule switched off or paused rolls past the slots it misses, so none are owed after.
 */
export class Scheduler {
  readonly #options: SchedulerOptions
  readonly #now: () => number
  // Schedules whose slot is making its worktree, which counts as their run still going.
  readonly #dispatching = new Set<string>()
  #ready = false

  constructor(options: SchedulerOptions) {
    this.#options = options
    this.#now = options.now ?? Date.now
  }

  /**
   * Ticks once the runner has reconciled, and looks straight away when a project's switches change, so a
   * schedule counts from when it was switched on. Returns the way to stop.
   */
  start(): () => void {
    const { ctx, store, runner } = this.#options
    let stopped = false
    void runner.reconciled.then(() => {
      if (stopped) return
      store.abandonClaims('Gouda stopped before its run started.')
      this.#ready = true
      this.#sweep()
    })
    const timer = setInterval(() => this.#sweep(), this.#options.tickMs ?? TICK_MS)
    const off = ctx.events.subscribe((channel) => {
      if (channel === 'workflows:triggers-changed') this.#sweep()
    })
    return () => {
      stopped = true
      clearInterval(timer)
      off()
    }
  }

  #sweep(): void {
    if (!this.#ready) return
    const { ctx, store, listing } = this.#options
    for (const project of ctx.projects.list()) {
      try {
        const enabled = store.enabled(project.id)
        if (!enabled.size && !store.hasSchedules(project.id)) continue
        const paused = store.paused(project.id)
        const loaded = listing(project.repoPath)
        for (const workflow of loaded.workflows) {
          for (const trigger of workflow.triggers ?? []) {
            if (trigger.on !== 'schedule') continue
            const key = { projectId: project.id, workflowId: workflow.id, triggerId: triggerId(trigger) }
            this.#advance(project, loaded, workflow, trigger, key, !paused && enabled.has(triggerKey(workflow.id, key.triggerId)))
          }
        }
      } catch (error) {
        console.error(error)
      }
    }
  }

  /** Moves one schedule on: starts it counting when first seen on, and runs its slot when one is due while it's on. */
  #advance(project: Project, loaded: WorkflowListing, workflow: LoadedWorkflow, trigger: WorkflowTrigger, key: ScheduleKey, on: boolean): void {
    const { store } = this.#options
    const cadence = triggerCadence(trigger)
    if (!cadence) return
    const timezone = triggerTimezone(trigger)
    const read = JSON.stringify({ cadence, timezone })
    const now = this.#now()
    const state = store.schedule(key)
    if (!state || state.cadence !== read) {
      if (!on && !state) return
      const anchorAt = state?.anchorAt ?? now
      store.setSchedule(key, { cadence: read, anchorAt, nextDueAt: nextOccurrence(cadence, now, timezone, anchorAt) })
      return
    }
    const due = dueSlot(cadence, timezone, state.nextDueAt, now, state.anchorAt)
    if (!due) return
    if (!on) {
      store.setSchedule(key, { cadence: read, anchorAt: state.anchorAt, nextDueAt: due.next })
      return
    }
    const slot = { subject: new Date(due.slot).toISOString(), dueAt: due.slot, catchUp: due.catchUp }
    if (!store.claimSlot(key, slot.subject, now, due.next)) return
    this.#run(project, loaded, workflow, trigger, cadence, key, slot).catch((error: unknown) => console.error(error))
  }

  /**
   * Claims a slot of a project's schedule and runs it, the way a due one runs. `ignoreLive` runs it even
   * while the schedule's last run is still going. False when the schedule isn't in the project's
   * workflows, or the slot was claimed before.
   */
  dispatch(key: ScheduleKey, slot: DueSlot, options: { ignoreLive?: boolean } = {}): Promise<boolean> {
    const { ctx, store, listing } = this.#options
    const project = ctx.projects.get(key.projectId)
    const loaded = listing(project.repoPath)
    const workflow = loaded.workflows.find((each) => each.id === key.workflowId)
    const trigger = workflow?.triggers?.find((each) => each.on === 'schedule' && triggerId(each) === key.triggerId)
    const cadence = trigger && triggerCadence(trigger)
    if (!workflow || !trigger || !cadence || !store.claimSlot(key, slot.subject, this.#now())) return Promise.resolve(false)
    return this.#run(project, loaded, workflow, trigger, cadence, key, slot, options.ignoreLive).then(() => true)
  }

  /** Runs a claimed slot in a new worktree, or records why it didn't, telling the project's primary worktree. */
  async #run(
    project: Project, loaded: WorkflowListing, workflow: LoadedWorkflow, trigger: WorkflowTrigger, cadence: Cadence,
    key: ScheduleKey, slot: DueSlot, ignoreLive = false,
  ): Promise<void> {
    const { ctx, store, runner, unavailable } = this.#options
    const flight = `${key.projectId}#${triggerKey(key.workflowId, key.triggerId)}`
    const skip = (outcome: 'skipped' | 'couldnt-run', reason: string) => {
      store.settleSlot(key, slot.subject, outcome, null, reason)
      const primary = ctx.worktrees.list(project.id).find((worktree) => worktree.isPrimary)
      if (primary) runner.state.notify({ worktreeId: primary.id, workflowId: workflow.id, kind: 'trigger-skipped', message: `${workflow.name} wasn’t started: ${reason}` })
    }
    try {
      await runner.reconciled
      if (!ignoreLive && (this.#dispatching.has(flight) || this.#live(key))) return skip('skipped', 'the last scheduled run is still going.')
      const { graph } = workflowTree(workflow, loaded)
      const problems = unavailable(workflow, graph)
      if (problems.length) return skip('couldnt-run', problems.join(' '))
      const event = { schedule: { dueAt: new Date(slot.dueAt).toISOString(), catchUp: slot.catchUp } }
      let inputs
      try {
        inputs = resolveWorkflowInputs(workflow, triggerInputs(trigger, event))
      } catch (error) {
        return skip('couldnt-run', messageOf(error, 'its inputs could not be filled.').split('\n').join('; '))
      }
      this.#dispatching.add(flight)
      try {
        const made = await this.#make(project, workflow, key, slot, triggerTimezone(trigger))
        const provisioned = await ctx.worktreeOps.provisioned(made.id)
        if (provisioned.status === 'failed') return skip('couldnt-run', `its worktree couldn’t be made: ${provisioned.error}`)
        const cause = cadenceInWords(cadence)
        const runId = runner.start(made.id, workflow, inputs, { graph, trigger: { triggerId: key.triggerId, on: 'schedule', cause, event } })
        store.settleSlot(key, slot.subject, 'started', runId, null)
        runner.state.notify({ worktreeId: made.id, runId, kind: 'triggered', message: `${workflow.name} started: ${cause}` })
      } finally {
        this.#dispatching.delete(flight)
      }
    } catch (error) {
      skip('couldnt-run', messageOf(error, 'something went wrong starting it.'))
    }
  }

  /** Whether a run this schedule started in its project, or a run below one, is still going. */
  #live(key: ScheduleKey): boolean {
    const { ctx, runner } = this.#options
    return runner.state.liveRuns().some((run) => {
      const root = run.rootRunId === run.id ? run : runner.state.run(run.rootRunId)
      if (root?.workflowId !== key.workflowId || root.trigger?.on !== 'schedule' || root.trigger.triggerId !== key.triggerId) return false
      try {
        return ctx.worktrees.get(root.worktreeId).projectId === key.projectId
      } catch {
        return false
      }
    })
  }

  /**
   * A new worktree for the slot, named and branched `<workflow>-<YYYYMMDD-HHMM>` at the slot's time in its
   * zone, taking the next free `-2`, `-3` when the name is taken, and cut from the default branch.
   */
  async #make(project: Project, workflow: LoadedWorkflow, key: ScheduleKey, slot: DueSlot, timezone: string): Promise<Worktree> {
    const { ctx } = this.#options
    const base = await this.#base(project)
    const stem = `${slug(workflow.id.slice(workflow.id.indexOf(':') + 1))}-${stampInZone(slot.dueAt, timezone)}`
    const taken = new Set([...await ctx.git.localBranches(project.repoPath), ...ctx.worktrees.list(project.id).map((worktree) => worktree.branch)])
    const origin: WorktreeOrigin = { kind: 'schedule', workflowId: key.workflowId, triggerId: key.triggerId, slot: slot.subject, base }
    for (let suffix = 1; suffix <= MAX_SUFFIX; suffix++) {
      const branch = suffix === 1 ? stem : `${stem}-${suffix}`
      if (taken.has(branch)) continue
      try {
        return await ctx.worktreeOps.create(project.id, { kind: 'new', name: branch, branch, base }, { origin })
      } catch (error) {
        if (!(error instanceof HttpError && error.code === 'duplicate_branch')) throw error
      }
    }
    throw new Error(`every name from ${stem} to ${stem}-${MAX_SUFFIX} is taken.`)
  }

  /** Origin's copy of the default branch, fetched first, when the project has an origin that has it, else the local one. */
  async #base(project: Project): Promise<string> {
    const { git } = this.#options.ctx
    if (!(await git.remoteUrl(project.repoPath))) return project.defaultBranch
    try {
      await git.run(project.repoPath, ['fetch', '--quiet', 'origin', project.defaultBranch], { timeoutMs: FETCH_TIMEOUT_MS })
    } catch (error) {
      console.error(error)
    }
    const remote = `origin/${project.defaultBranch}`
    return (await git.tryRun(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}`])) ? remote : project.defaultBranch
  }
}
