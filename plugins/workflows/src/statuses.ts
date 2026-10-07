// Shared by the service and the renderer, so the two agree on which runs and steps are still live.
import type { WorkflowRunStatus, WorkflowStepStatus } from './contract.ts'

const LIVE = ['running', 'gated', 'cancelling'] as const satisfies readonly WorkflowRunStatus[]

/** A status a run ends in. */
export type FinishStatus = Exclude<WorkflowRunStatus, (typeof LIVE)[number]>

/** A run that is still going, or still stopping. */
export const LIVE_RUN: ReadonlySet<WorkflowRunStatus> = new Set(LIVE)
export const TERMINAL_RUN: ReadonlySet<WorkflowRunStatus> = new Set<FinishStatus>(['done', 'completed-with-failures', 'failed', 'safety-rail', 'cancelled'])
export const TERMINAL_STEP: ReadonlySet<WorkflowStepStatus> = new Set<WorkflowStepStatus>(['done', 'failed', 'skipped', 'safety-rail', 'cancelled'])

/** A run that halted, and the step that halted it, which a retry can pick back up. */
export const RETRYABLE_RUN: ReadonlySet<WorkflowRunStatus> = new Set<WorkflowRunStatus>(['failed', 'safety-rail', 'completed-with-failures'])
export const RETRYABLE_STEP: ReadonlySet<WorkflowStepStatus> = new Set<WorkflowStepStatus>(['failed', 'safety-rail'])
