import type { RunState } from './state.ts'
import type { RunTermination } from './termination.ts'

/**
 * Picks live runs back up after the service starts. A step that was running when the service
 * stopped goes back to pending, so handlers must be safe to run again. A run past its deadline
 * stops at its limit, and one that was cancelling finishes cancelling. Returns the runs to tick.
 */
export async function reconcileRuns(state: RunState, termination: RunTermination, now = Date.now()): Promise<string[]> {
  const resumed: string[] = []
  for (const run of state.store.runsIn(['running', 'gated', 'cancelling'])) {
    if (run.deadlineAt != null && run.deadlineAt <= now) {
      await termination.safetyRail(run.id, 'Safety rail: workflow deadline exhausted before restart recovery.')
    } else if (run.status === 'cancelling') {
      await termination.cancel(run.id, run.error ?? 'Cancellation completed after restart.')
    } else {
      for (const step of state.steps(run.id)) {
        if (step.status === 'running') state.setStep(step.id, { status: 'pending', error: 'restarted: step re-queued after app restart' })
      }
      resumed.push(run.id)
    }
  }
  return resumed
}
