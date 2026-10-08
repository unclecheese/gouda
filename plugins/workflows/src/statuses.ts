// Shared by the service and the renderer, so the two agree on which runs and steps are still live.
import type { WorkflowRunStatus, WorkflowStepStatus } from './contract.ts'

const LIVE = ['running', 'gated', 'cancelling'] as const satisfies readonly WorkflowRunStatus[]

/** A status a run ends in. */
export type FinishStatus = Exclude<WorkflowRunStatus, (typeof LIVE)[number]>

/** A run that is still going, or still stopping. */
export const LIVE_RUN: ReadonlySet<WorkflowRunStatus> = new Set(LIVE)
export const TERMINAL_RUN: ReadonlySet<WorkflowRunStatus> = new Set<FinishStatus>(['done', 'completed-with-failures', 'failed', 'safety-rail', 'cancelled'])
export const TERMINAL_STEP: ReadonlySet<WorkflowStepStatus> = new Set<WorkflowStepStatus>(['done', 'completed-with-failures', 'failed', 'skipped', 'safety-rail', 'cancelled'])
/** A step that finished, with output the steps after it can read. Finishing with failures doesn't halt the run. */
export const FINISHED_STEP: ReadonlySet<WorkflowStepStatus> = new Set<WorkflowStepStatus>(['done', 'completed-with-failures'])

/** A run that halted, or finished with failures, and the step that did, which a retry can pick back up. */
export const RETRYABLE_RUN: ReadonlySet<WorkflowRunStatus> = new Set<WorkflowRunStatus>(['failed', 'safety-rail', 'completed-with-failures'])
export const RETRYABLE_STEP: ReadonlySet<WorkflowStepStatus> = new Set<WorkflowStepStatus>(['failed', 'safety-rail', 'completed-with-failures'])
