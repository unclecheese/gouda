import type { EventBus } from '@gouda/server/events.ts'
import type { WorkflowNotice, WorkflowRunChanged, WorkflowStep, WorkflowStepChanged, WorkflowStepEventMessage, WorkflowStepStatus } from '../../contract.ts'
import type { RunPatch, RunRecord, StepPatch, WorkflowStore } from '../store.ts'

export const TERMINAL_RUN = new Set(['done', 'completed-with-failures', 'failed', 'safety-rail', 'cancelled'])
export const TERMINAL_STEP = new Set(['done', 'failed', 'skipped', 'safety-rail', 'cancelled'])

/** Every run and step write goes through here, and the events go out only on a real status edge. */
export class RunState {
  readonly store: WorkflowStore
  readonly #events: EventBus

  constructor(store: WorkflowStore, events: EventBus) {
    this.store = store
    this.#events = events
  }

  /** Says a new run exists, once it and all of its steps are readable. */
  announce(runId: string): void {
    const run = this.store.run(runId)
    if (run) this.#events.publish('workflows:run-changed', { worktreeId: run.worktreeId, runId, status: run.status } satisfies WorkflowRunChanged)
  }

  run(runId: string): RunRecord | undefined {
    return this.store.run(runId)
  }

  steps(runId: string): WorkflowStep[] {
    return this.store.steps(runId)
  }

  setRun(runId: string, patch: RunPatch): void {
    const before = patch.status == null ? undefined : this.store.run(runId)
    this.store.updateRun(runId, patch)
    if (before && before.status !== patch.status) {
      this.#events.publish('workflows:run-changed', { worktreeId: before.worktreeId, runId, status: patch.status! } satisfies WorkflowRunChanged)
    }
  }

  setStep(id: string, patch: StepPatch): boolean {
    return this.setStepIf(id, undefined, patch)
  }

  /** Writes only while the step's status is still `expected`. */
  setStepIf(id: string, expected: WorkflowStepStatus | undefined, patch: StepPatch): boolean {
    const before = patch.status == null ? undefined : this.store.step(id)
    if (!this.store.updateStep(id, patch, expected)) return false
    if (before && before.status !== patch.status) {
      this.#events.publish('workflows:step-changed', { runId: before.runId, stepId: before.stepId, status: patch.status! } satisfies WorkflowStepChanged)
    }
    return true
  }

  notify(notice: WorkflowNotice): void {
    this.#events.publish('workflows:notice', notice satisfies WorkflowNotice)
  }

  emit(runId: string, stepId: string, event: Record<string, unknown>): void {
    this.#events.publish('workflows:step-event', { runId, stepId, event } satisfies WorkflowStepEventMessage)
  }
}
