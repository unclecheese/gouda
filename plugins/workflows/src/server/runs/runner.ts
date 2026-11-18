import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import type { LoadedWorkflow, WorkflowDef, WorkflowRunNotice, WorkflowRunDetail, WorkflowStep, WorkflowValue } from '../../contract.ts'
import { FINISHED_STEP, TERMINAL_RUN, type FinishStatus } from '../../statuses.ts'
import { workflowEdges } from '../../workflow-edges.ts'
import type { StepKindEntry } from '../kinds.ts'
import { collectOutputs } from '../outputs.ts'
import { StepExecution } from '../steps/execution.ts'
import { runForDetail, type NewRun, type RunRecord, type WorkflowStore } from '../store.ts'
import { ChildRuns, type NewChildRun } from './children.ts'
import type { Handoffs } from './handoffs.ts'
import type { Isolation, IsolatedWorktree, IsolationOwner } from './isolation.ts'
import { reconcileRuns } from './recovery.ts'
import { retryStep, type RetryOutcome } from './retry.ts'
import { RunState } from './state.ts'
import { RunTermination } from './termination.ts'

export type GateResolution = 'resolved' | 'not-found' | 'already-resolved'

const FINISHED_NOTICE: Partial<Record<FinishStatus, [WorkflowRunNotice['kind'], string]>> = {
  done: ['run-done', 'finished'],
  failed: ['run-failed', 'failed'],
  'completed-with-failures': ['run-failed', 'finished with failures'],
  'safety-rail': ['run-failed', 'stopped at a limit'],
}

/**
 * Runs workflows over the store. There is no loop held open: `tick` starts whatever is ready and
 * returns, and every step that settles ticks its run again. The rows are the checkpoint.
 */
export class WorkflowRunner {
  readonly state: RunState
  readonly children: ChildRuns
  readonly #execution: StepExecution
  readonly #termination: RunTermination
  /** Settles once the restart sweep has run. Anything that changes a run waits for it, so it can't race the sweep. */
  reconciled: Promise<void> = Promise.resolve()
  readonly #handoffs: Handoffs
  readonly #kinds: ReadonlyMap<string, StepKindEntry>
  // Ticks computing right now, and runs owed another tick because something settled meanwhile. The
  // guard means "a tick is computing", never "a step is executing".
  readonly #ticking = new Set<string>()
  readonly #owed = new Set<string>()
  // Claimed before the row says running, so a tick that lands while a step is starting can't start it twice.
  readonly #starting = new Set<string>()
  readonly #deadlines = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #sessions: Pick<AgentsPlugin, 'stopRunSessions'> | undefined
  // A run's sessions still being stopped after it ended. A retry waits for them before it starts a turn.
  readonly #sessionStops = new Map<string, Promise<void>>()
  readonly #isolation: Isolation | undefined
  #stopping = false

  /** Without `isolation`, a step that asks for a worktree of its own fails. */
  constructor(
    store: WorkflowStore, events: EventBus, kinds: ReadonlyMap<string, StepKindEntry>, handoffs: Handoffs,
    sessions?: Pick<AgentsPlugin, 'stopRunSessions'>, isolation?: Isolation,
  ) {
    this.state = new RunState(store, events)
    this.#handoffs = handoffs
    this.#sessions = sessions
    this.#isolation = isolation
    this.#kinds = kinds
    this.#execution = new StepExecution({
      state: this.state,
      kind: (kind) => kinds.get(kind),
      handoff: (run, stepName, text) => handoffs.write(run, stepName, text),
      finishRun: (runId, status, error) => this.finishRun(runId, status, error),
      settleChildren: (runId, stepId) => this.children.settle(runId, stepId),
      isolate: (worktreeId, owner, signal) => this.#isolate(worktreeId, owner, signal),
      named: (worktreeId, target, signal) => this.#named(worktreeId, target, signal),
      place: (worktreeId) => this.#isolation?.place(worktreeId),
    })
    this.children = new ChildRuns({
      state: this.state,
      startChild: (child) => this.#startChild(child),
      persist: (run, step, def, outcome) => this.#execution.persist(run, step, def, outcome),
      tick: (runId) => this.#settle(this.tick(runId)),
      isolate: (worktreeId, owner, signal) => this.#isolate(worktreeId, owner, signal),
      named: (worktreeId, target, signal) => this.#named(worktreeId, target, signal),
    })
    this.#termination = new RunTermination({
      state: this.state,
      abortRun: (runId) => this.#execution.abortRun(runId),
      abortStep: (runId, stepId) => this.#execution.abortStep(runId, stepId),
      finishRun: (runId, status, error) => this.finishRun(runId, status, error),
    })
  }

  /**
   * Picks up the runs the last service left live. Called once, when the service starts. A sweep that
   * fails is logged, and leaves whatever it didn't reach for the next start rather than blocking runs.
   */
  reconcile(): Promise<void> {
    const services = { state: this.state, termination: this.#termination, finishRun: this.finishRun.bind(this) }
    this.reconciled = reconcileRuns(services).then(
      (resumed) => {
        for (const run of resumed) {
          this.armDeadline(run)
          this.#settle(this.tick(run.id))
          // A child that finished while the service was down settled nothing.
          for (const step of this.state.steps(run.id)) {
            if (step.status === 'waiting-children') this.#settle(this.children.settle(run.id, step.stepId))
          }
        }
      },
      (error: unknown) => console.error(error),
    )
    return this.reconciled
  }

  /** Aborts every handler and leaves the rows for the next start to pick back up. */
  stop(): void {
    this.#stopping = true
    this.#execution.stop()
    this.#ticking.clear()
    this.#owed.clear()
    this.#starting.clear()
    for (const timer of this.#deadlines.values()) clearTimeout(timer)
    this.#deadlines.clear()
  }

  /**
   * Starts a run of the workflow on the worktree. The definition is frozen into the run as it is now,
   * with `graph`, every workflow its tree can start, and the trigger that started it, if one did.
   */
  start(worktreeId: string, workflow: LoadedWorkflow, inputs: Record<string, WorkflowValue>, options: Pick<NewRun, 'graph' | 'trigger'> = {}): string {
    return this.#begin(worktreeId, workflow, inputs, options)
  }

  #startChild({ id, worktreeId, workflow, inputs, parent, name }: NewChildRun): void {
    this.#begin(worktreeId, workflow, inputs, { id, parent, name })
  }

  #begin(worktreeId: string, workflow: LoadedWorkflow, inputs: Record<string, WorkflowValue>, extra: Pick<NewRun, 'id' | 'name' | 'parent' | 'graph' | 'trigger'>): string {
    const { id: workflowId, layer: _layer, file: _file, ...def } = workflow
    const own = def.maxWallTimeMs == null ? null : Date.now() + def.maxWallTimeMs
    // A child never outlives the run that started it.
    const parentDeadline = extra.parent ? (this.state.run(extra.parent.runId)?.deadlineAt ?? null) : null
    const deadlineAt = own == null || parentDeadline == null ? (own ?? parentDeadline) : Math.min(own, parentDeadline)
    const runId = this.state.createRun({ ...extra, worktreeId, workflowId, def: def satisfies WorkflowDef, inputs, deadlineAt })
    this.armDeadline({ id: runId, deadlineAt })
    this.state.announce(runId)
    this.#settle(this.tick(runId))
    return runId
  }

  cancelRun(runId: string, reason?: string): Promise<void> {
    return this.#termination.cancel(runId, reason)
  }

  killStep(runId: string, stepId: string): Promise<void> {
    return this.#termination.kill(runId, stepId)
  }

  retryStep(runId: string, stepId: string, prompt?: string): RetryOutcome {
    const edited = prompt === undefined ? undefined : { prompt, runsAgent: (kind: string) => this.#kinds.get(kind)?.describe.runsAgent === true }
    const result = retryStep(this.state, runId, stepId, edited)
    if (result.outcome !== 'retried') return result
    for (const id of result.runIds) {
      const run = this.state.run(id)!
      this.armDeadline(run)
      this.#settle(this.#handoffs.resume(run))
      this.#settle(this.tick(id))
    }
    return result
  }

  /** Cancels a worktree's live runs, before its folder goes away. */
  async cancelWorktreeRuns(worktreeId: string, reason: string): Promise<void> {
    for (const run of this.state.liveRuns()) {
      if (run.worktreeId === worktreeId) await this.cancelRun(run.id, reason)
    }
  }

  /** Forgets a worktree's runs and their steps. */
  async deleteWorktreeRuns(worktreeId: string): Promise<void> {
    await this.cancelWorktreeRuns(worktreeId, 'The worktree was deleted.')
    this.state.deleteRuns(worktreeId)
  }

  detail(runId: string): WorkflowRunDetail | undefined {
    const run = this.state.run(runId)
    if (!run) return undefined
    const worktrees = this.#treeWorktrees(run).map(({ id, name, branch }) => ({ id, name, branch }))
    const budgeted = new Set(run.def.steps.filter((def) => def.budget).map((def) => def.id))
    const live = this.state.liveOutput(runId)
    const steps = this.state.steps(runId).map((step) => {
      const liveOutput = step.status === 'running' ? live.get(step.stepId) : undefined
      return {
        ...step,
        ...(budgeted.has(step.stepId) ? { attemptUsage: this.state.turns.spent(runId, step.stepId) } : {}),
        ...(liveOutput ? { liveOutput } : {}),
      }
    })
    return { ...runForDetail(run), steps, parent: this.children.parent(run), children: this.children.children(runId), worktrees }
  }

  #named(worktreeId: string, target: string, signal: AbortSignal): Promise<IsolatedWorktree> {
    if (!this.#isolation) return Promise.reject(new Error('Steps can’t run in another worktree here.'))
    return this.#isolation.named(worktreeId, target, signal)
  }

  #isolate(worktreeId: string, owner: IsolationOwner, signal: AbortSignal): Promise<IsolatedWorktree> {
    if (!this.#isolation) return Promise.reject(new Error('Steps can’t run in a worktree of their own here.'))
    return this.#isolation.provide(worktreeId, owner, signal)
  }

  /** The ready worktrees the run and every run below it made for their steps, that aren't archived. */
  #treeWorktrees(run: RunRecord) {
    if (!this.#isolation) return []
    return this.#isolation.made(run.worktreeId, new Set(this.state.descendants(run.id)))
  }

  /**
   * Archives the worktrees a run's tree made for its steps, which nothing archives on its own.
   * Uncommitted changes in any of them refuse the lot unless `force`.
   */
  async archiveWorktrees(runId: string, force: boolean): Promise<void> {
    const run = this.state.run(runId)
    if (run && this.#isolation) await this.#isolation.archive(this.#treeWorktrees(run), force)
  }

  /** One pass over the graph: start everything whose predecessors are settled, then return. */
  async tick(runId: string): Promise<void> {
    if (this.#stopping) return
    if (this.#ticking.has(runId)) {
      this.#owed.add(runId)
      return
    }
    this.#ticking.add(runId)
    try {
      await this.#sessionStops.get(runId)
      if (this.#stopping) return
      const run = this.state.run(runId)
      if (!run || (run.status !== 'running' && run.status !== 'gated')) return
      const steps = this.state.steps(runId)
      // A failed step with the run still live means the service stopped between the two writes.
      // Finish the halt rather than carry on past it.
      const halted = steps.find((step) => step.status === 'failed' || step.status === 'safety-rail')
      if (halted) {
        await this.finishRun(runId, halted.status === 'safety-rail' ? 'safety-rail' : 'failed', halted.error ?? `Step '${halted.name}' failed.`)
        return
      }
      // A skipped predecessor counts as settled: that is how a branch is not taken, and the step
      // after the decision still has to run. So does one that finished with failures, for the steps
      // after it to deal with them.
      const edges = workflowEdges(run.def.steps)
      const settled = new Set(steps.filter((step) => FINISHED_STEP.has(step.status) || step.status === 'skipped').map((step) => step.stepId))
      const ready = steps.filter((step) =>
        step.status === 'pending'
        && !this.#starting.has(step.id)
        && (edges.get(step.stepId) ?? []).every((id) => settled.has(id)))
      if (!ready.length) {
        const busy = steps.some((step) => step.status === 'running' || step.status === 'waiting-gate' || step.status === 'waiting-children' || this.#starting.has(step.id))
        if (!busy) await this.#finishIdle(run, steps)
        return
      }
      const defs = new Map(run.def.steps.map((step) => [step.id, step]))
      for (const step of ready) {
        const def = defs.get(step.stepId)
        if (!def) {
          await this.finishRun(runId, 'failed', `Step '${step.name}' is not in this run's definition.`)
          return
        }
        this.#starting.add(step.id)
        this.#settle(this.#execution.execute(run, step, def, steps, edges)
          .catch((error: unknown) => {
            this.state.setStep(step.id, { status: 'failed', error: messageOf(error, 'Step failed.') })
          })
          .finally(() => {
            this.#starting.delete(step.id)
            this.#settle(this.tick(runId))
          }))
      }
    } finally {
      this.#ticking.delete(runId)
      if (this.#owed.delete(runId) && !this.#stopping) this.#settle(this.tick(runId))
    }
  }

  /**
   * Ends a run with nothing left to do, once its named outputs check out: done, or finished with failures
   * when a step did. Outputs that don't check out fail the run, naming the first.
   */
  async #finishIdle(run: RunRecord, steps: readonly WorkflowStep[]): Promise<void> {
    let outputs
    try {
      outputs = collectOutputs(run.def, steps)
    } catch (error) {
      await this.finishRun(run.id, 'failed', messageOf(error, 'The run’s outputs could not be read.'))
      return
    }
    if (outputs) this.state.setRun(run.id, { outputs })
    const failures = steps.filter((step) => step.status === 'completed-with-failures')
    if (!failures.length) await this.finishRun(run.id, 'done')
    else await this.finishRun(run.id, 'completed-with-failures', failures.map((step) => `Step '${step.name}': ${step.error}`).join(' '))
  }

  /** Stops the run at a limit when its wall time runs out, whatever it is doing then. */
  armDeadline(run: Pick<RunRecord, 'id' | 'deadlineAt'>): void {
    clearTimeout(this.#deadlines.get(run.id))
    this.#deadlines.delete(run.id)
    if (run.deadlineAt == null || this.#stopping) return
    this.#deadlines.set(run.id, setTimeout(() => {
      this.#deadlines.delete(run.id)
      this.#settle(this.finishRun(run.id, 'safety-rail', 'Safety rail: workflow deadline exhausted.'))
    }, Math.max(0, run.deadlineAt - Date.now())))
  }

  /** Work nothing waits on. A failure is logged, except while shutting down, when the store may already be closed. */
  #settle(work: Promise<unknown>): void {
    work.catch((error: unknown) => {
      if (!this.#stopping) console.error(error)
    })
  }

  /**
   * Answers a waiting gate. The step leaves `waiting-gate` in the same write that checks it is still
   * there, so of two answers only the first counts. Rejecting fails the run.
   */
  async resolveGate(runId: string, stepId: string, approved: boolean): Promise<GateResolution> {
    const step = this.state.step(runId, stepId)
    if (!step) return 'not-found'
    if (!approved) {
      if (!this.state.setStepIf(step.id, 'waiting-gate', { status: 'failed', error: 'Rejected at the human gate.' })) return 'already-resolved'
      await this.finishRun(runId, 'failed', `Gate '${step.name}' rejected.`)
      return 'resolved'
    }
    if (!this.state.setStepIf(step.id, 'waiting-gate', { status: 'done', result: { approved: true } })) return 'already-resolved'
    // Another gate still waiting, here or in a child run, keeps the run needing you.
    this.state.syncGate(runId)
    this.#settle(this.tick(runId))
    return 'resolved'
  }

  async finishRun(runId: string, status: FinishStatus, error?: string): Promise<void> {
    clearTimeout(this.#deadlines.get(runId))
    this.#deadlines.delete(runId)
    const run = this.state.run(runId)
    if (!run || TERMINAL_RUN.has(run.status)) return
    // A run that finished with failures still finished: nothing of it is left going to stop.
    const stopped = status !== 'done' && status !== 'completed-with-failures'
    if (stopped) this.#termination.halt(runId, error ?? 'The run stopped.')
    // A run stopped at a limit still says what its steps got as far as, for the run that started it to read.
    const outputs = status === 'safety-rail' ? collectOutputs(run.def, this.state.steps(runId), true) : undefined
    this.state.setRun(runId, { status, error: error ?? null, ...(outputs ? { outputs } : {}) })
    this.#stopSessions(runId)
    // Whatever stops a run stops the child runs its steps started.
    if (stopped) await this.#termination.cancelChildren(runId, error ?? 'The run stopped.')
    await this.#handoffs.finish(run, status)
    // A child run's ending is told through the run that started it.
    const notice = run.parentRunId ? undefined : FINISHED_NOTICE[status]
    if (notice) this.state.notify({ worktreeId: run.worktreeId, runId, kind: notice[0], message: `${run.name} ${notice[1]}` })
    await this.children.finished(run)
  }

  /** Stops the Claude processes behind the run's sessions, which a retry starts again. */
  #stopSessions(runId: string): void {
    if (!this.#sessions) return
    const stopped = this.#sessions.stopRunSessions(runId).catch((error: unknown) => {
      if (!this.#stopping) console.error(error)
    })
    this.#sessionStops.set(runId, stopped)
    void stopped.finally(() => {
      if (this.#sessionStops.get(runId) === stopped) this.#sessionStops.delete(runId)
    })
  }
}
