// Runs schedule triggers while the service is up. Each tick compares the clock with when each switched-on
// schedule is next due, so a slot missed while Gouda was closed or asleep is caught up on the next tick.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isProjectFolder, type Project, type Worktree, type WorktreeOrigin } from '@gouda/protocol/domain.ts'
import { NO_EXT_TRANSPORT } from '@gouda/server/git.ts'
import { conflict, HttpError, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { cadenceInWords, dueSlot, nextOccurrence, stampInZone, triggerCadence, triggerTimezone, type Cadence } from '../../cadence.ts'
import type { LoadedWorkflow, WorkflowListing, WorkflowRunChanged, WorkflowScheduleHistory, WorkflowScheduleState, WorkflowTrigger, WorkflowTriggersChanged } from '../../contract.ts'
import { resolveWorkflowInputs } from '../definition.ts'
import type { WorkflowRunner } from '../runs/runner.ts'
import type { WorkflowGraph } from '../store.ts'
import { workflowTree } from '../tree.ts'
import { triggerId, triggerInputs } from './definition.ts'
import { triggerKey, type ScheduleKey, type TriggerStore } from './store.ts'
import type { UpcomingSchedule } from '../../contract.ts'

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
  /** The workflows a commit of the project's repo holds, read from its tree, with the personal ones. */
  committed(project: Project, ref: string): Promise<WorkflowListing>
  /** Why each of a workflow's steps, and its child workflows' steps, can't run on this service. */
  unavailable(workflow: LoadedWorkflow, graph: WorkflowGraph): string[]
  now?: () => number
  /** How often it looks for due slots. */
  tickMs?: number
}

/** A schedule trigger as the default branch has it, with its project, the listing it's in and its cadence. */
type Found = { key: ScheduleKey; project: Project; loaded: WorkflowListing; workflow: LoadedWorkflow; trigger: WorkflowTrigger; cadence: Cadence }
/** A schedule switched on in a project that isn't paused. */
type Armed = Omit<Found, 'project' | 'loaded'>

/** Each schedule trigger in a project's listing, with the cadence it reads as. */
function* schedulesIn(project: Project, loaded: WorkflowListing): Generator<Found> {
  for (const workflow of loaded.workflows) {
    for (const trigger of workflow.triggers ?? []) {
      const cadence = trigger.on === 'schedule' && triggerCadence(trigger)
      if (cadence) yield { key: { projectId: project.id, workflowId: workflow.id, triggerId: triggerId(trigger) }, project, loaded, workflow, trigger, cadence }
    }
  }
}

/** How the scheduler reads a schedule, so it knows when the cadence or zone it counted from changes. */
const reading = (cadence: Cadence, timezone: string): string => JSON.stringify({ cadence, timezone })

const flightOf = (key: ScheduleKey): string => `${key.projectId}#${triggerKey(key.workflowId, key.triggerId)}`

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1)

const ABANDONED = 'Gouda stopped before its run started.'

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/**
 * Runs each schedule trigger switched on in a project that isn't paused, reading the workflows the
 * project's default branch has committed, origin's copy when there is one, and the personal folder holds. Each slot is claimed before it runs, so it
 * runs at most once; one overdue by more than a round catches up once and the schedule resumes from
 * now. A schedule switched off or paused rolls past the slots it misses, so none are owed after.
 */
export class Scheduler {
  readonly #options: SchedulerOptions
  readonly #now: () => number
  // Schedules whose slot is making its worktree, which counts as their run still going.
  readonly #dispatching = new Set<string>()
  #ready = false
  #stopped = false
  // A sweep reads git, so one asked for while another is going runs once that ends.
  #sweeping = false
  #again = false

  constructor(options: SchedulerOptions) {
    this.#options = options
    this.#now = options.now ?? Date.now
  }

  /**
   * Ticks once the runner has reconciled, and looks straight away when a project's switches change, so a
   * schedule first seen on starts counting then, and its `every` slots go on counting from there. Settles
   * the slots a stopped service left making their worktree, and tidies up after each scheduled run that
   * finishes done. Returns the way to stop.
   */
  start(): () => void {
    const { ctx, store, runner } = this.#options
    void runner.reconciled.then(() => {
      if (this.#stopped) return
      const abandoned = store.abandonClaims(ABANDONED)
      this.#ready = true
      this.#sweep()
      this.#abandoned(abandoned).catch((error: unknown) => console.error(error))
    })
    const timer = setInterval(() => this.#sweep(), this.#options.tickMs ?? TICK_MS)
    const off = ctx.events.subscribe((channel, payload) => {
      if (channel === 'workflows:triggers-changed') this.#sweep()
      const changed = payload as WorkflowRunChanged
      if (channel === 'workflows:run-changed' && changed.status === 'done' && changed.runId === changed.rootRunId) {
        this.#tidy(changed.runId).catch((error: unknown) => console.error(error))
      }
    })
    return () => {
      this.#stopped = true
      clearInterval(timer)
      off()
    }
  }

  #sweep(): void {
    if (!this.#ready || this.#stopped) return
    if (this.#sweeping) {
      this.#again = true
      return
    }
    this.#sweeping = true
    this.#sweepProjects().catch((error: unknown) => console.error(error)).finally(() => {
      this.#sweeping = false
      if (!this.#again) return
      this.#again = false
      this.#sweep()
    })
  }

  async #sweepProjects(): Promise<void> {
    const { ctx, store } = this.#options
    for (const project of ctx.projects.list()) {
      try {
        if (!store.enabled(project.id).size && !store.hasSchedules(project.id)) continue
        const loaded = await this.listing(project)
        if (this.#stopped) return
        const enabled = store.enabled(project.id)
        const paused = store.paused(project.id)
        for (const found of schedulesIn(project, loaded)) this.#advance(found, !paused && enabled.has(triggerKey(found.key.workflowId, found.key.triggerId)))
      } catch (error) {
        console.error(error)
      }
    }
  }

  /** How many schedules are switched on in projects that aren't paused, as each project's default branch has them. */
  async armed(): Promise<number> {
    return (await this.#armedSchedules()).length
  }

  /** The switched-on schedules in projects that aren't paused, once the scheduler has counted them, soonest due first. */
  async upcoming(): Promise<UpcomingSchedule[]> {
    const upcoming: UpcomingSchedule[] = []
    for (const { key, workflow, trigger, cadence } of await this.#armedSchedules()) {
      const state = this.#options.store.schedule(key)
      if (state?.cadence === reading(cadence, triggerTimezone(trigger))) upcoming.push({ workflow: workflow.name, projectId: key.projectId, at: state.nextDueAt })
    }
    return upcoming.sort((a, b) => a.at - b.at)
  }

  async #armedSchedules(): Promise<Armed[]> {
    const { ctx, store } = this.#options
    const armed: Armed[] = []
    for (const project of ctx.projects.list()) {
      const enabled = store.enabled(project.id)
      if (!enabled.size || store.paused(project.id)) continue
      try {
        for (const found of schedulesIn(project, await this.listing(project))) {
          if (enabled.has(triggerKey(found.key.workflowId, found.key.triggerId))) armed.push(found)
        }
      } catch (error) {
        console.error(error)
      }
    }
    return armed
  }

  /** The workflows the project's default branch has committed, as the scheduler runs them now, with the personal ones. */
  async listing(project: Project): Promise<WorkflowListing> {
    return this.#options.committed(project, await this.#ref(project))
  }

  /** Moves one schedule on: starts it counting when first seen on, and runs its slot when one is due while it's on. */
  #advance(found: Found, on: boolean): void {
    const { store } = this.#options
    const { key, trigger, cadence } = found
    const timezone = triggerTimezone(trigger)
    const read = reading(cadence, timezone)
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
    this.#run(found, slot).catch((error: unknown) => console.error(error))
  }

  /**
   * Runs a schedule now, in a slot of its own, the way a due one runs. Refused while the schedule's last
   * run is still going, unless `ignoreLive`. Returns the slot's subject without waiting for its run to start.
   */
  async runNow(key: ScheduleKey, { ignoreLive = false }: { ignoreLive?: boolean } = {}): Promise<string> {
    const found = await this.#find(key)
    if (!found) throw notFound('Schedule')
    if (!ignoreLive && this.#running(key)) throw conflict('schedule_running', 'The last scheduled run is still going.')
    const slot = { subject: `manual:${randomUUID()}`, dueAt: this.#now(), catchUp: false }
    if (this.#options.store.claimSlot(key, slot.subject, this.#now())) this.#run(found, slot, ignoreLive).catch((error: unknown) => console.error(error))
    return slot.subject
  }

  /** The schedule's slots the ledger keeps, newest first, each with the worktree its run is in while that run is kept. */
  async history(key: ScheduleKey): Promise<WorkflowScheduleHistory> {
    if (!(await this.#find(key))) throw notFound('Schedule')
    const { store, runner } = this.#options
    return { slots: store.slots(key).map((slot) => ({ ...slot, worktreeId: (slot.runId && runner.state.run(slot.runId)?.worktreeId) || null })) }
  }

  /**
   * Where a schedule trigger stands, for the triggers listing. `on` says whether it's switched on in a
   * project that isn't paused, and `onDefaultBranch` whether the project's default branch has it.
   */
  standing(key: ScheduleKey, trigger: WorkflowTrigger, on: boolean, onDefaultBranch: boolean): WorkflowScheduleState | undefined {
    const cadence = triggerCadence(trigger)
    if (!cadence) return undefined
    const { ctx, store } = this.#options
    const timezone = triggerTimezone(trigger)
    const state = store.schedule(key)
    const counted = on && onDefaultBranch && state?.cadence === reading(cadence, timezone)
    return {
      cadence: cadenceInWords(cadence),
      timezone,
      nextDueAt: counted ? state.nextDueAt : null,
      last: store.slots(key)[0] ?? null,
      anchorAt: state?.anchorAt ?? null,
      onDefaultBranch,
      defaultBranch: ctx.projects.get(key.projectId).defaultBranch,
    }
  }

  /** The schedule as the project's default branch has it at `ref`, or as the scheduler reads it now without one. */
  async #find(key: ScheduleKey, ref?: string): Promise<Found | null> {
    const { ctx, committed } = this.#options
    const project = ctx.projects.get(key.projectId)
    const loaded = await committed(project, ref ?? await this.#ref(project))
    const workflow = loaded.workflows.find((each) => each.id === key.workflowId)
    const trigger = workflow?.triggers?.find((each) => each.on === 'schedule' && triggerId(each) === key.triggerId)
    const cadence = trigger && triggerCadence(trigger)
    return workflow && trigger && cadence ? { key, project, loaded, workflow, trigger, cadence } : null
  }

  /**
   * Runs a claimed slot in a new worktree cut from the default branch, fetched first, with the workflow
   * as that branch has it, or records why it didn't, telling the project's primary worktree. A worktree
   * made for a slot that then couldn't run is archived when it has nothing to show.
   */
  async #run(found: Found, slot: DueSlot, ignoreLive = false): Promise<void> {
    const { ctx, store, runner, unavailable } = this.#options
    const { key, project } = found
    let { workflow } = found
    const flight = flightOf(key)
    let made: Worktree | undefined
    const skip = async (outcome: 'skipped' | 'couldnt-run', reason: string) => {
      if (made) await this.#archiveEmpty(made.id).catch((error: unknown) => console.error(error))
      store.settleSlot(key, slot.subject, outcome, null, reason)
      this.#changed(key.projectId)
      this.#notifySkipped(project, workflow, reason)
    }
    try {
      await runner.reconciled
      if (!ignoreLive && this.#running(key)) return await skip('skipped', 'the last scheduled run is still going.')
      this.#dispatching.add(flight)
      try {
        const { base, note } = await this.#base(project)
        const committed = await this.#find(key, base)
        if (!committed) return await skip('couldnt-run', `it isn’t on ${base} any more.`)
        const { trigger, loaded, cadence } = committed
        workflow = committed.workflow
        const { graph } = workflowTree(workflow, loaded)
        const problems = unavailable(workflow, graph)
        if (problems.length) return await skip('couldnt-run', problems.join(' '))
        const event = { schedule: { dueAt: new Date(slot.dueAt).toISOString(), catchUp: slot.catchUp } }
        let inputs
        try {
          inputs = resolveWorkflowInputs(workflow, triggerInputs(trigger, event))
        } catch (error) {
          return await skip('couldnt-run', messageOf(error, 'its inputs could not be filled.').split('\n').join('; '))
        }
        made = await this.#make(project, workflow, key, slot, base, triggerTimezone(trigger))
        const provisioned = await ctx.worktreeOps.provisioned(made.id)
        if (provisioned.status === 'failed') return await skip('couldnt-run', `its worktree couldn’t be made: ${provisioned.error}`)
        const manual = slot.subject.startsWith('manual:')
        const cause = manual ? 'Run now' : `Scheduled: ${lowerFirst(cadenceInWords(cadence))}`
        const runId = runner.start(made.id, workflow, inputs, { graph, trigger: { triggerId: key.triggerId, on: 'schedule', cause, event } })
        store.settleSlot(key, slot.subject, 'started', runId, note)
        this.#changed(key.projectId)
        runner.state.notify({ worktreeId: made.id, runId, kind: 'triggered', message: `${workflow.name} started: ${cause}` })
      } finally {
        this.#dispatching.delete(flight)
      }
    } catch (error) {
      await skip('couldnt-run', messageOf(error, 'something went wrong starting it.'))
    }
  }

  #notifySkipped(project: Project, workflow: Pick<LoadedWorkflow, 'id' | 'name'>, reason: string): void {
    const { ctx, runner } = this.#options
    const primary = ctx.worktrees.list(project.id).find(isProjectFolder)
    if (primary) runner.state.notify({ worktreeId: primary.id, workflowId: workflow.id, kind: 'trigger-skipped', message: `${workflow.name} wasn’t started: ${reason}` })
  }

  /** Settles the slots a stopped service left making their worktree: each worktree with nothing to show is archived, and each slot told. */
  async #abandoned(slots: Array<ScheduleKey & { subject: string }>): Promise<void> {
    const { ctx } = this.#options
    for (const slot of slots) {
      try {
        const project = ctx.projects.get(slot.projectId)
        const made = ctx.worktrees.list(project.id).find(({ origin, archivedAt }) => archivedAt == null && origin?.kind === 'schedule'
          && origin.workflowId === slot.workflowId && origin.triggerId === slot.triggerId && origin.slot === slot.subject)
        if (made) await this.#archiveEmpty(made.id)
        const found = await this.#find(slot)
        this.#changed(project.id)
        this.#notifySkipped(project, found?.workflow ?? { id: slot.workflowId, name: slot.workflowId }, ABANDONED)
      } catch (error) {
        console.error(error)
      }
    }
  }

  /** Says a schedule's slot settled, so its row shows how it went and when it's next due. */
  #changed(projectId: string): void {
    this.#options.ctx.events.publish('workflows:triggers-changed', { projectId } satisfies WorkflowTriggersChanged)
  }

  /** Whether the schedule's slot is making its worktree, or a run it started is still going. */
  #running(key: ScheduleKey): boolean {
    return this.#dispatching.has(flightOf(key)) || this.#live(key)
  }

  /** Archives the worktree a scheduled run finished done in when it has nothing to show, once no run is going in it. */
  async #tidy(runId: string): Promise<void> {
    const { runner } = this.#options
    const run = runner.state.run(runId)
    if (run?.trigger?.on !== 'schedule') return
    if (runner.state.liveRuns().some((each) => each.worktreeId === run.worktreeId)) return
    await this.#archiveEmpty(run.worktreeId)
  }

  /**
   * Archives a scheduled worktree that has nothing to show: no changes, and no commits ahead of the base
   * it was cut from, along with the branch the schedule made, which holds nothing of its own. One that's
   * gone, or turns out dirty, is left alone.
   */
  async #archiveEmpty(worktreeId: string): Promise<void> {
    const { ctx } = this.#options
    let worktree: Worktree
    try {
      worktree = ctx.worktrees.get(worktreeId)
    } catch {
      return
    }
    const origin = worktree.origin
    if (origin?.kind !== 'schedule' || worktree.archivedAt != null) return
    const { repoPath } = ctx.projects.get(worktree.projectId)
    if (existsSync(worktree.path) && (await ctx.git.status(worktree.path).catch(() => null))?.dirty !== false) return
    const ahead = await ctx.git.tryRun(repoPath, ['rev-list', '--count', `${origin.base}..refs/heads/${origin.branch}`])
    if (ahead !== '0' && (ahead != null || (await ctx.git.branchExists(repoPath, origin.branch)))) return
    if (worktree.provisioning) ctx.worktrees.update(worktree.id, { provisioning: null })
    await ctx.worktreeOps.archive(worktree.id)
    await ctx.git.tryRun(repoPath, ['branch', '-D', origin.branch])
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
  async #make(project: Project, workflow: LoadedWorkflow, key: ScheduleKey, slot: DueSlot, base: string, timezone: string): Promise<Worktree> {
    const { ctx } = this.#options
    const stem = `${slug(workflow.id.slice(workflow.id.indexOf(':') + 1))}-${stampInZone(slot.dueAt, timezone)}`
    const taken = new Set([...await ctx.git.localBranches(project.repoPath), ...ctx.worktrees.list(project.id).map((worktree) => worktree.branch)])
    for (let suffix = 1; suffix <= MAX_SUFFIX; suffix++) {
      const branch = suffix === 1 ? stem : `${stem}-${suffix}`
      if (taken.has(branch)) continue
      const origin: WorktreeOrigin = { kind: 'schedule', workflowId: key.workflowId, triggerId: key.triggerId, slot: slot.subject, base, branch }
      try {
        return await ctx.worktreeOps.create(project.id, { kind: 'new', name: branch, branch, base }, { origin })
      } catch (error) {
        if (!(error instanceof HttpError && error.code === 'duplicate_branch')) throw error
      }
    }
    throw new Error(`every name from ${stem} to ${stem}-${MAX_SUFFIX} is taken.`)
  }

  /**
   * The base remote's copy of the default branch, fetched first, when the project has that remote and it has the
   * branch, else the local one. When the fetch fails, the local one, with a note saying so for the slot.
   */
  async #base(project: Project): Promise<{ base: string; note: string | null }> {
    const { git } = this.#options.ctx
    if (await git.remote(project.repoPath, project.baseRemote)) {
      try {
        await git.run(project.repoPath, [...NO_EXT_TRANSPORT, 'fetch', '--quiet', project.baseRemote, project.defaultBranch], { timeoutMs: FETCH_TIMEOUT_MS })
      } catch {
        return { base: project.defaultBranch, note: `Couldn’t fetch ${project.baseRemote}; ran from the local ${project.defaultBranch}.` }
      }
    }
    return { base: await this.#ref(project), note: null }
  }

  /** The base remote's copy of the default branch as last fetched, when there is one, else the local one. */
  async #ref(project: Project): Promise<string> {
    const remote = `${project.baseRemote}/${project.defaultBranch}`
    return (await this.#options.ctx.git.tryRun(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}`])) ? remote : project.defaultBranch
  }
}
