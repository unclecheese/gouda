import type { EventBus } from '@gouda/server/events.ts'
import type { WorkflowNotice, WorkflowRun, WorkflowRunChanged, WorkflowStep, WorkflowStepChanged, WorkflowStepEventMessage, WorkflowStepStatus } from '../../contract.ts'
import { LIVE_RUN } from '../../statuses.ts'
import type { DispatchLedger } from '../dispatch-ledger.ts'
import type { NewRun, RunPatch, RunRecord, StepPatch, WorkflowStore } from '../store.ts'
import type { TurnLedger } from '../turn-ledger.ts'

const LIVE_OUTPUT_CHARS = 200_000

/**
 * Every run and step write goes through here, and the events go out only on a real status edge. The
 * dispatch and turn ledgers are the store's own, since nobody hears of their writes. What a running step has put out
 * is kept here too, until its status moves on.
 */
export class RunState {
  readonly #store: WorkflowStore
  readonly #events: EventBus
  readonly #live = new Map<string, Map<string, string>>()
  readonly dispatches: DispatchLedger
  readonly turns: TurnLedger

  constructor(store: WorkflowStore, events: EventBus) {
    this.#store = store
    this.#events = events
    this.dispatches = store.dispatches
    this.turns = store.turns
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

  /** Live runs a person or a schedule started, leaving out the child runs below them. */
  liveRootRuns(): RunRecord[] {
    return this.liveRuns().filter((run) => run.id === run.rootRunId)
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

  /** The ids of a run and every run below it. */
  descendants(runId: string): string[] {
    return this.#store.descendants(runId)
  }

  /** A run and each run above it, nearest first. */
  ancestry(runId: string): RunRecord[] {
    return this.#store.ancestry(runId)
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
      this.#forget(before.runId, before.stepId)
      const rootRunId = this.#store.run(before.runId)?.rootRunId ?? before.runId
      this.#events.publish('workflows:step-changed', { runId: before.runId, rootRunId, stepId: before.stepId, status: patch.status! } satisfies WorkflowStepChanged)
    }
    return true
  }

  notify(notice: WorkflowNotice): void {
    this.#events.publish('workflows:notice', notice satisfies WorkflowNotice)
  }

  emit(runId: string, stepId: string, event: Record<string, unknown>): void {
    if ((event.type === 'stdout' || event.type === 'stderr') && typeof event.text === 'string') {
      const steps = this.#live.get(runId) ?? new Map<string, string>()
      steps.set(stepId, ((steps.get(stepId) ?? '') + event.text).slice(-LIVE_OUTPUT_CHARS))
      this.#live.set(runId, steps)
    }
    this.#events.publish('workflows:step-event', { runId, stepId, event } satisfies WorkflowStepEventMessage)
  }

  /** What each of the run's steps has put out since its status last moved, by step id. */
  liveOutput(runId: string): ReadonlyMap<string, string> {
    return this.#live.get(runId) ?? new Map()
  }

  #forget(runId: string, stepId: string): void {
    const steps = this.#live.get(runId)
    steps?.delete(stepId)
    if (steps?.size === 0) this.#live.delete(runId)
  }
}
