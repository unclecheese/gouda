import { TERMINAL_RUN, TERMINAL_STEP, type FinishStatus } from '../../statuses.ts'
import type { RunState } from './state.ts'

type TerminationServices = {
  state: RunState
  abortRun(runId: string): void
  abortStep(runId: string, stepId: string): void
  finishRun(runId: string, status: FinishStatus, error?: string): Promise<void>
}

const STOPPED = 'Stopped.'

/** Stops a run, or one of its steps, before it finishes on its own. */
export class RunTermination {
  readonly #services: TerminationServices

  constructor(services: TerminationServices) {
    this.#services = services
  }

  /** Aborts every in-flight handler and settles the run and each unsettled step cancelled. */
  async cancel(runId: string, reason = 'Run cancelled.'): Promise<void> {
    const { state } = this.#services
    const run = state.run(runId)
    if (!run || TERMINAL_RUN.has(run.status)) return
    if (run.status !== 'cancelling') state.setRun(runId, { status: 'cancelling', error: reason })
    this.halt(runId, reason)
    for (const step of state.steps(runId)) {
      if (step.status === 'pending') state.setStep(step.id, { status: 'cancelled', error: reason })
    }
    await this.#services.finishRun(runId, 'cancelled', reason)
  }

  /**
   * Aborts the run's in-flight handlers and settles the steps they ran cancelled. Pending steps stay
   * pending: they never started, and a retry can tell them apart from interrupted work.
   */
  halt(runId: string, reason: string): void {
    const { state } = this.#services
    this.#services.abortRun(runId)
    for (const step of state.steps(runId)) {
      if (!TERMINAL_STEP.has(step.status) && step.status !== 'pending') state.setStep(step.id, { status: 'cancelled', error: reason })
    }
  }

  /** Cancels the child runs a run's steps started that are still live, and theirs. */
  async cancelChildren(runId: string, reason: string): Promise<void> {
    for (const child of this.#services.state.childRuns(runId)) {
      if (!TERMINAL_RUN.has(child.status)) await this.cancel(child.id, reason)
    }
  }

  /** Stops one unsettled step, which fails it. That halts the run the way any failure does, so the step can be retried. */
  async kill(runId: string, stepId: string): Promise<void> {
    const { state } = this.#services
    const run = state.run(runId)
    const step = state.step(runId, stepId)
    if (!run || !step || TERMINAL_RUN.has(run.status) || TERMINAL_STEP.has(step.status)) return
    state.setStep(step.id, { status: 'failed', error: STOPPED })
    this.#services.abortStep(runId, stepId)
    await this.#services.finishRun(runId, 'failed', `Step '${step.name}': ${STOPPED}`)
  }
}
