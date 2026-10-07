import { unreachableSteps } from './graph.ts'
import type { RunState } from './state.ts'

const RETRYABLE_RUN = new Set(['failed', 'safety-rail', 'completed-with-failures'])
const RETRYABLE_STEP = new Set(['failed', 'safety-rail'])

export type RetryOutcome = { outcome: 'retried' } | { outcome: 'not-found' } | { outcome: 'refused'; error: string }

/** A prompt to retry an agent step with, and how to tell whether a step's kind runs an agent. */
export type EditedPrompt = { prompt: string; runsAgent(kind: string): boolean }

/** What a retried step keeps of its record when it starts again: the prompt it was first given. */
export function retryRecord(inputs: unknown): { originalPrompt?: string } {
  const originalPrompt = (inputs as { originalPrompt?: unknown } | null)?.originalPrompt
  return typeof originalPrompt === 'string' ? { originalPrompt } : {}
}

/**
 * Puts a failed step back to pending and the run back to running. The steps skipped only because of
 * it come back with it, and so does work the halt interrupted. A done step stays done. The caller
 * ticks the run.
 *
 * An edited prompt replaces the step's prompt in the run's frozen definition, and the step's record
 * keeps the one it was first given.
 */
export function retryStep(state: RunState, runId: string, stepId: string, edited?: EditedPrompt, now = Date.now()): RetryOutcome {
  const run = state.run(runId)
  const rows = state.steps(runId)
  const step = rows.find((row) => row.stepId === stepId)
  if (!run || !step) return { outcome: 'not-found' }
  if (!RETRYABLE_RUN.has(run.status)) return { outcome: 'refused', error: `A ${run.status} run cannot be retried.` }
  if (!RETRYABLE_STEP.has(step.status)) return { outcome: 'refused', error: `Select a failed step to retry; this step is ${step.status}.` }
  if (run.deadlineAt != null && run.deadlineAt <= now) return { outcome: 'refused', error: 'The original workflow deadline has expired. Start a fresh run.' }
  if (edited && !edited.runsAgent(step.kind)) return { outcome: 'refused', error: 'Only a step that runs an agent takes an edited prompt.' }

  if (edited) {
    const originalPrompt = retryRecord(step.inputs).originalPrompt ?? run.def.steps.find((def) => def.id === stepId)?.prompt ?? ''
    state.setStep(step.id, { inputs: { ...(step.inputs as object | null), originalPrompt } })
    state.setRun(runId, { def: { ...run.def, steps: run.def.steps.map((def) => (def.id === stepId ? { ...def, prompt: edited.prompt } : def)) } })
  }
  // A fresh allowance of iterations, in the same session, for a step that loops.
  state.setStep(step.id, { status: 'pending', error: null, iteration: 0 })
  const revived = unreachableSteps(run.def, new Set([stepId]))
  for (const row of rows) {
    if (row.id === step.id) continue
    if ((row.status === 'skipped' && revived.has(row.stepId)) || row.status === 'cancelled') state.setStep(row.id, { status: 'pending', error: null })
  }
  state.setRun(runId, { status: 'running', error: null })
  return { outcome: 'retried' }
}
