import type { Usage } from '@gouda/protocol/domain.ts'
import type { EventBus } from '@gouda/server/events.ts'
import type { WorkflowNotice, WorkflowRun, WorkflowRunChanged, WorkflowStep, WorkflowStepChanged, WorkflowStepEventMessage, WorkflowStepStatus } from '../../contract.ts'
import { LIVE_RUN } from '../../statuses.ts'
import type { Dispatch, DispatchPatch, NewDispatch, NewRun, RunPatch, RunRecord, StepPatch, TurnOwner, WorkflowStore } from '../store.ts'

/** Every run and step write goes through here, and the events go out only on a real status edge. */
export class RunState {
  readonly #store: WorkflowStore
  readonly #events: EventBus

  constructor(store: WorkflowStore, events: EventBus) {
    this.#store = store
    this.#events = events
  }

  /** Writes a new run and its pending steps. Nothing hears of it until it is announced. */
  createRun(run: NewRun): string {
    return this.#store.createRun(run)
  }

  /** Says a new run exists, once it and all of its steps are readable. */
  announce(runId: string): void {
    const run = this.#store.run(runId)
    if (run) this.#events.publish('workflows:run-changed', { worktreeId: run.worktreeId, runId, rootRunId: run.rootRunId, status: run.status } satisfies WorkflowRunChanged)
  }

  run(runId: string): RunRecord | undefined {
    return this.#store.run(runId)
  }

  steps(runId: string): WorkflowStep[] {
    return this.#store.steps(runId)
  }

  step(runId: string, stepId: string): WorkflowStep | undefined {
    return this.steps(runId).find((step) => step.stepId === stepId)
  }

  /** Runs still going or still stopping, across every worktree. */
  liveRuns(): RunRecord[] {
    return this.#store.runsIn([...LIVE_RUN])
  }

  runs(worktreeId: string): WorkflowRun[] {
    return this.#store.runs(worktreeId)
  }

  recent(limit: number): WorkflowRun[] {
    return this.#store.recent(limit)
  }

  worktreesWithRuns(): string[] {
    return this.#store.worktreesWithRuns()
  }

  deleteRuns(worktreeId: string): void {
    this.#store.deleteRuns(worktreeId)
  }

  childRuns(parentRunId: string): RunRecord[] {
    return this.#store.childRuns(parentRunId)
  }

  reserveDispatches(dispatches: readonly NewDispatch[], limit: number): Dispatch[] | null {
    return this.#store.reserveDispatches(dispatches, limit)
  }

  retireDispatches(parentRunId: string, parentStepId: string): void {
    this.#store.retireDispatches(parentRunId, parentStepId)
  }

  updateDispatch(callerKey: string, patch: DispatchPatch): void {
    this.#store.updateDispatch(callerKey, patch)
  }

  dispatches(parentRunId: string, parentStepId?: string): Dispatch[] {
    return this.#store.dispatches(parentRunId, parentStepId)
  }

  dispatchOf(childRunId: string): Dispatch | undefined {
    return this.#store.dispatchOf(childRunId)
  }

  /** A child run going in or out of needing you takes its parent with it. */
  setRun(runId: string, patch: RunPatch): void {
    const before = patch.status == null ? undefined : this.#store.run(runId)
    this.#store.updateRun(runId, patch)
    if (before && before.status !== patch.status) {
      this.#events.publish('workflows:run-changed', { worktreeId: before.worktreeId, runId, rootRunId: before.rootRunId, status: patch.status! } satisfies WorkflowRunChanged)
      if (before.parentRunId && (before.status === 'gated' || patch.status === 'gated')) this.syncGate(before.parentRunId)
    }
  }

  /** Whether a run waits on a person: at one of its own gates, or through a child run that does. */
  needsYou(runId: string): boolean {
    return this.#store.steps(runId).some((step) => step.status === 'waiting-gate')
      || this.#store.childRuns(runId).some((child) => child.status === 'gated')
  }

  /** Moves a live run between running and gated to match whether it needs you. */
  syncGate(runId: string): void {
    const run = this.#store.run(runId)
    if (!run || (run.status !== 'running' && run.status !== 'gated')) return
    const status = this.needsYou(runId) ? 'gated' : 'running'
    if (status !== run.status) this.setRun(runId, { status })
  }

  setStep(id: string, patch: StepPatch): boolean {
    return this.setStepIf(id, undefined, patch)
  }

  /** Writes only while the step's status is still `expected`. */
  setStepIf(id: string, expected: WorkflowStepStatus | undefined, patch: StepPatch): boolean {
    const before = patch.status == null ? undefined : this.#store.step(id)
    if (!this.#store.updateStep(id, patch, expected)) return false
    if (before && before.status !== patch.status) {
      const rootRunId = this.#store.run(before.runId)?.rootRunId ?? before.runId
      this.#events.publish('workflows:step-changed', { runId: before.runId, rootRunId, stepId: before.stepId, status: patch.status! } satisfies WorkflowStepChanged)
    }
    return true
  }

  reserveTurn(owner: TurnOwner): string {
    return this.#store.reserveTurn(owner)
  }

  /** Adds what a turn spent to its step and run and those above them. Nothing hears of it until the step's status next moves. */
  settleTurn(turnId: string, usage: Usage): void {
    this.#store.settleTurn(turnId, usage)
  }

  /** Adds what a turn turns out to have spent once it has ended, the way settling it did. */
  amendTurn(turnId: string, usage: Partial<Usage>): void {
    this.#store.amendTurn(turnId, usage)
  }

  releaseTurn(turnId: string): void {
    this.#store.releaseTurn(turnId)
  }

  releaseStaleTurns(): void {
    this.#store.releaseStaleTurns()
  }

  retireTurns(runId: string, stepId: string): void {
    this.#store.retireTurns(runId, stepId)
  }

  spent(runId: string, stepId?: string): Usage {
    return this.#store.spent(runId, stepId)
  }

  notify(notice: WorkflowNotice): void {
    this.#events.publish('workflows:notice', notice satisfies WorkflowNotice)
  }

  emit(runId: string, stepId: string, event: Record<string, unknown>): void {
    this.#events.publish('workflows:step-event', { runId, stepId, event } satisfies WorkflowStepEventMessage)
  }
}
