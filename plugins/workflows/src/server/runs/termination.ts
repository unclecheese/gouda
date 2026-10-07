import type { FinishStatus } from '../steps/execution.ts'
import { TERMINAL_RUN, TERMINAL_STEP, type RunState } from './state.ts'

type TerminationServices = {
  state: RunState
  abortRun(runId: string): void
  abortStep(runId: string, stepId: string): void
  finishRun(runId: string, status: FinishStatus, error?: string): Promise<void>
}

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
    this.#services.abortRun(runId)
    for (const step of state.steps(runId)) {
      if (!TERMINAL_STEP.has(step.status)) state.setStep(step.id, { status: 'cancelled', error: reason })
    }
    await this.#services.finishRun(runId, 'cancelled', reason)
  }

  /** Stops one unsettled step. The run can't carry on past it, so the run settles cancelled too. */
  async kill(runId: string, stepId: string): Promise<void> {
    const { state } = this.#services
    const run = state.run(runId)
    const step = state.steps(runId).find((candidate) => candidate.stepId === stepId)
    if (!run || !step || TERMINAL_RUN.has(run.status) || TERMINAL_STEP.has(step.status)) return
    this.#services.abortStep(runId, stepId)
    state.setStep(step.id, { status: 'cancelled', error: 'Step killed by user.' })
    await this.#services.finishRun(runId, 'cancelled', `Step '${step.name}' was killed.`)
  }

  /** Stops the run at a limit. Interrupted steps are cancelled; ones that never started stay pending. */
  async safetyRail(runId: string, reason: string): Promise<void> {
    const { state } = this.#services
    const run = state.run(runId)
    if (!run || TERMINAL_RUN.has(run.status)) return
    if (run.status !== 'cancelling') state.setRun(runId, { status: 'cancelling', error: reason })
    await this.#services.finishRun(runId, 'safety-rail', reason)
  }
}
