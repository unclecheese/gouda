// The small vocabulary a step kind emits through `StepHandlerContext.emit`, so the run detail can draw
// progress without knowing which plugin contributed the kind. A kind may send anything else; the
// detail shows what it doesn't recognise as JSON.
import type { ChecksWaitProgress } from './contract.ts'

/** A captured command's output, chunk by chunk. The renderer keeps a tail, not the whole stream. */
export type OutputStepEvent = { type: 'stdout' | 'stderr'; text: string }

/** One line of "what it is doing now", from any kind. */
export type ProgressStepEvent = { type: 'progress'; text: string }

/** How many rows a data kind has read so far. */
export type RowsStepEvent = { type: 'rows'; count: number }

/** How the checks a waiting gate watches stand, and how long it has waited. */
export type ChecksStepEvent = ChecksWaitProgress

export type WorkflowStepEventBody = OutputStepEvent | ProgressStepEvent | RowsStepEvent | ChecksStepEvent

export const WORKFLOW_STEP_EVENT_TYPES = ['stdout', 'stderr', 'progress', 'rows', 'checks'] as const

/** True when the event is one this vocabulary describes. */
export function isWorkflowStepEvent(event: unknown): event is WorkflowStepEventBody {
  const type = (event as { type?: unknown } | null)?.type
  return typeof type === 'string' && (WORKFLOW_STEP_EVENT_TYPES as readonly string[]).includes(type)
}
