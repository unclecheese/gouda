import { messageOf } from '@gouda/ui/errors.ts'
import { durationInWords } from '../../cadence.ts'
import { cancelledOutcome, type StepHandler, type StepHandlerContext, type StepHandlerOutcome, type WorkflowStep, type WorkflowStepDef } from '../../contract.ts'
import { stepUnavailable, type StepKindEntry } from '../kinds.ts'
import { TERMINAL_STEP, type FinishStatus } from '../../statuses.ts'
import type { RunState } from '../runs/state.ts'
import { runSummary, type RunRecord } from '../store.ts'
import { untakenSteps } from '../runs/graph.ts'
import { admitTurn } from '../runs/budgets.ts'
import { retryRecord } from '../runs/retry.ts'
import { readBinding } from '../bindings.ts'
import { ownerOf, type IsolatedWorktree, type IsolationOwner } from '../runs/isolation.ts'
import { Semaphore } from '../runs/semaphore.ts'
import { chosenBranch, unmatchedVerdict } from './decide.ts'
import type { RunPlace } from '../templates.ts'
import { prepareStep, type PreparedStep } from './prepare.ts'

/** How many steps run at once across the service. A workflow's `max_concurrency` can only lower it. */
export const MAX_CONCURRENT_STEPS = 4

type ExecutionServices = {
  state: RunState
  kind(kind: string): StepKindEntry | undefined
  handoff(run: RunRecord, stepName: string, text: string): Promise<void>
  finishRun(runId: string, status: FinishStatus, error?: string): Promise<void>
  /** Settles a step waiting on child runs that have all finished. */
  settleChildren(runId: string, stepId: string): Promise<void>
  /** The ready worktree an isolated step works in, branched from `worktreeId`. Throws with the reason when it can't be made. */
  isolate(worktreeId: string, owner: IsolationOwner, signal: AbortSignal): Promise<IsolatedWorktree>
  /** The ready worktree `target` of `worktreeId`'s project. Throws with the reason when it isn't one. */
  named(worktreeId: string, target: string, signal: AbortSignal): Promise<IsolatedWorktree>
  /** The run's worktree and its pull request, as templates read them, or undefined when it's gone. */
  place(worktreeId: string): RunPlace | undefined
}

/**
 * An isolated step's output, with the worktree it worked in: added to its structured object, or beside its
 * text as `result`. A step stopped at a limit after its turn keeps what the turn put out the same way.
 */
function withWorktree(outcome: StepHandlerOutcome, worktree: IsolatedWorktree): StepHandlerOutcome {
  const output = outcome.status === 'done' || (outcome.status === 'safety-rail' && (outcome.result !== undefined || outcome.structured !== undefined))
  if (!output) return outcome
  const { structured } = outcome
  const object = structured != null && typeof structured === 'object' && !Array.isArray(structured)
  return { ...outcome, structured: object ? { ...structured, ...worktree } : { result: structured ?? outcome.result ?? null, ...worktree } }
}

/** Runs one step and records its outcome. The runner keeps the graph and the run's lifecycle. */
export class StepExecution {
  readonly #active = new Map<string, Map<string, AbortController>>()
  readonly #slots = new Semaphore(MAX_CONCURRENT_STEPS)
  readonly #services: ExecutionServices
  #stopping = false

  constructor(services: ExecutionServices) {
    this.#services = services
  }

  stop(): void {
    this.#stopping = true
    for (const handlers of this.#active.values()) for (const controller of handlers.values()) controller.abort()
    this.#active.clear()
  }

  abortRun(runId: string): void {
    for (const controller of this.#active.get(runId)?.values() ?? []) controller.abort()
  }

  abortStep(runId: string, stepId: string): void {
    this.#active.get(runId)?.get(stepId)?.abort()
  }

  #register(runId: string, stepId: string, controller: AbortController): void {
    const handlers = this.#active.get(runId) ?? new Map<string, AbortController>()
    handlers.set(stepId, controller)
    this.#active.set(runId, handlers)
  }

  #unregister(runId: string, stepId: string, controller: AbortController): void {
    const handlers = this.#active.get(runId)
    if (handlers?.get(stepId) === controller) handlers.delete(stepId)
    if (!handlers?.size) this.#active.delete(runId)
  }

  async execute(run: RunRecord, step: WorkflowStep, def: WorkflowStepDef, rows: readonly WorkflowStep[], edges: ReadonlyMap<string, string[]>): Promise<void> {
    const { state } = this.#services
    // Starting a run refuses a kind the service lacks, so this is a run picked back up without the plugin it needs.
    const { kind } = def
    const entry = this.#services.kind(kind)
    const handler = entry?.handler
    if (!handler) {
      const error = stepUnavailable(def, this.#services.kind) ?? 'The step could not start.'
      state.setStep(step.id, { status: 'failed', error })
      await this.#services.finishRun(run.id, 'failed', error)
      return
    }
    let prepared
    try {
      prepared = prepareStep(run, def, rows, edges, this.#services.place(run.worktreeId))
    } catch (error) {
      const message = messageOf(error, 'The step could not start.')
      state.setStep(step.id, { status: 'failed', error: message })
      await this.#services.finishRun(run.id, 'failed', `Step '${def.name}': ${message}`)
      return
    }
    const controller = new AbortController()
    this.#register(run.id, step.stepId, controller)
    // A whole tree of runs shares its root's limit, so starting children never adds slots.
    const root = run.rootRunId === run.id ? run : (state.run(run.rootRunId) ?? run)
    let outcome: StepHandlerOutcome | undefined
    try {
      // An agent step in a worktree of its own, or one an earlier step names, waits for it before it takes a slot.
      const isolated = def.isolation === 'worktree' && entry?.describe.runsAgent ? await this.#isolate(run, step, def, controller.signal) : undefined
      const named = !isolated && def.worktree !== undefined && entry?.describe.runsAgent ? await this.#named(run, step, prepared, controller.signal) : undefined
      const moved = isolated ?? named
      const timeoutMs = def.timeoutMs ?? entry?.describe.defaultTimeoutMs
      const work = () => this.#run(run, moved?.step ?? step, prepared, handler, controller, moved?.worktree.worktreeId ?? run.worktreeId, timeoutMs)
      outcome = entry?.describe.slotless
        ? await work()
        : await this.#slots.use(controller.signal, work, { key: root.id, limit: root.def.maxConcurrency ?? MAX_CONCURRENT_STEPS })
      if (isolated) outcome = withWorktree(outcome, isolated.worktree)
    } catch (error) {
      // Stopped while it waited for a slot, it never started, so it stays pending. Anything else fails it.
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        outcome = { status: 'failed', error: messageOf(error, 'The step could not run.') }
      }
    } finally {
      this.#unregister(run.id, step.stepId, controller)
    }
    // Shutting down leaves the rows as they are, for the next start to pick back up. A step retried
    // while this attempt wound down belongs to the newer attempt.
    if (this.#stopping || !outcome || this.#active.get(run.id)?.has(step.stepId)) return
    await this.persist(run, step, def, outcome)
  }

  /**
   * Makes, or finds, the step's own worktree, with the step running meanwhile. A step that moves to a
   * new worktree, because its last one was archived, starts a new session there too.
   */
  async #isolate(run: RunRecord, step: WorkflowStep, def: WorkflowStepDef, signal: AbortSignal): Promise<{ step: WorkflowStep; worktree: IsolatedWorktree }> {
    this.#services.state.setStep(step.id, { status: 'running', error: null })
    return this.#moveTo(step, await this.#services.isolate(run.worktreeId, ownerOf(run, def), signal))
  }

  /** Finds the worktree an earlier step names for the step to work in, and waits for it to be ready. */
  async #named(run: RunRecord, step: WorkflowStep, prepared: PreparedStep, signal: AbortSignal): Promise<{ step: WorkflowStep; worktree: IsolatedWorktree }> {
    const target = readBinding(prepared.def.worktree!, { inputs: prepared.inputs, steps: prepared.values })
    if (typeof target !== 'string' || !target) throw new Error('The worktree to work in isn’t a worktree’s id.')
    this.#services.state.setStep(step.id, { status: 'running', error: null })
    return this.#moveTo(step, await this.#services.named(run.worktreeId, target, signal))
  }

  /** Puts the step in `worktree`, with a new session when it moves there from another. */
  #moveTo(step: WorkflowStep, worktree: IsolatedWorktree): { step: WorkflowStep; worktree: IsolatedWorktree } {
    if (worktree.worktreeId === step.worktreeId) return { step, worktree }
    this.#services.state.setStep(step.id, { worktreeId: worktree.worktreeId, ...(step.sessionId ? { sessionId: null } : {}) })
    return { step: { ...step, worktreeId: worktree.worktreeId, sessionId: null }, worktree }
  }

  /** Runs the step's handler, stopping it at a safety rail once it has run `timeoutMs`. */
  async #run(
    run: RunRecord, step: WorkflowStep, prepared: PreparedStep, handler: StepHandler, controller: AbortController, worktreeId: string, timeoutMs: number | undefined,
  ): Promise<StepHandlerOutcome> {
    const { state } = this.#services
    if (run.deadlineAt != null && run.deadlineAt <= Date.now()) return { status: 'safety-rail', error: 'Workflow wall-time budget exhausted.' }
    const inputs = {
      ...retryRecord(step.inputs),
      ...(prepared.renderedPrompt ? { prompt: prepared.renderedPrompt } : {}),
      ...(prepared.def.with ? { with: prepared.def.with } : {}),
    }
    state.setStep(step.id, { status: 'running', error: null, ...(Object.keys(inputs).length ? { inputs } : {}) })
    const context: StepHandlerContext = {
      run: runSummary(run),
      step: { ...step, status: 'running' },
      def: prepared.def,
      renderedPrompt: prepared.renderedPrompt,
      signal: controller.signal,
      worktreeId,
      inputs: prepared.inputs,
      upstream: prepared.upstream,
      values: prepared.values,
      emit: ({ event }) => state.emit(run.id, step.stepId, event),
      checkpoint: (progress) => state.setStep(step.id, progress),
      needsYou: () => this.#needsYou(run, step, prepared.def),
      reserveTurn: () => admitTurn(state, run, step.stepId, prepared.def.budget),
    }
    let timedOut = false
    const timer = timeoutMs == null ? undefined : setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    let outcome: StepHandlerOutcome
    try {
      outcome = await handler(context)
    } catch (error) {
      outcome = controller.signal.aborted
        ? cancelledOutcome
        : { status: 'failed', error: messageOf(error, 'Step handler failed.') }
    } finally {
      clearTimeout(timer)
    }
    return timedOut ? { status: 'safety-rail', error: `Timed out after ${durationInWords(timeoutMs!)}.` } : outcome
  }

  #needsYou(run: RunRecord, step: WorkflowStep, def: WorkflowStepDef): void {
    this.#services.state.notify({ worktreeId: run.worktreeId, runId: run.id, stepId: step.stepId, kind: 'gate', message: `${run.name} needs you: ${def.name}` })
  }

  /** Records what a step came to, and what that means for its run. */
  async persist(run: RunRecord, step: WorkflowStep, def: WorkflowStepDef, outcome: StepHandlerOutcome): Promise<void> {
    const { state } = this.#services
    const current = state.run(run.id)
    const row = state.step(run.id, step.stepId)
    // A step stopped, or a run halted, while the handler wound down has already been settled.
    if (!current || (current.status !== 'running' && current.status !== 'gated') || !row || TERMINAL_STEP.has(row.status)) return
    if (outcome.status === 'waiting-gate') {
      state.setStep(step.id, { status: 'waiting-gate', ...(outcome.inputs !== undefined ? { inputs: outcome.inputs } : {}) })
      state.setRun(run.id, { status: 'gated' })
      this.#needsYou(run, step, def)
      return
    }
    if (outcome.status === 'waiting-children') {
      state.setStep(step.id, { status: 'waiting-children' })
      // A child that finished before this write has nothing left to wake the step.
      await this.#services.settleChildren(run.id, step.stepId)
      return
    }
    if (outcome.status === 'cancelled') {
      state.setStep(step.id, { status: 'cancelled', error: outcome.error ?? cancelledOutcome.error })
      await this.#services.finishRun(run.id, 'cancelled', outcome.error ?? `Step '${def.name}' cancelled.`)
      return
    }
    const patch = {
      ...(outcome.inputs !== undefined ? { inputs: outcome.inputs } : {}),
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(outcome.structured !== undefined ? { structured: outcome.structured } : {}),
      ...(outcome.sessionId !== undefined ? { sessionId: outcome.sessionId } : {}),
    }
    if (outcome.status === 'failed' || outcome.status === 'safety-rail') {
      state.setStep(step.id, { ...patch, status: outcome.status, error: outcome.error })
      await this.#services.finishRun(run.id, outcome.status, `Step '${def.name}': ${outcome.error}`)
      return
    }
    // The steps after it run on, to deal with the failures, and the run ends finished with failures.
    if (outcome.status === 'completed-with-failures') {
      state.setStep(step.id, { ...patch, status: outcome.status, error: outcome.error })
      return
    }
    const taken = def.branches ? chosenBranch(def, outcome.structured) : undefined
    if (def.branches && !taken) {
      const error = unmatchedVerdict(def, outcome.structured)
      state.setStep(step.id, { ...patch, status: 'failed', error })
      await this.#services.finishRun(run.id, 'failed', error)
      return
    }
    state.setStep(step.id, { ...patch, status: 'done' })
    // With no await since the done write, so no tick sees the decision settled and its branches all pending.
    if (taken) {
      const rows = state.steps(run.id)
      const untaken = untakenSteps(current.def, def, taken, rows)
      for (const row of rows) if (untaken.has(row.stepId)) state.setStep(row.id, { status: 'skipped' })
    }
    if (outcome.handoff) await this.#services.handoff(run, def.name, outcome.handoff)
  }
}
