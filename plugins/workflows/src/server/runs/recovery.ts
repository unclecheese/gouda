import type { FinishStatus } from '../steps/execution.ts'
import type { RunRecord } from '../store.ts'
import type { RunState } from './state.ts'
import type { RunTermination } from './termination.ts'

type RecoveryServices = {
  state: RunState
  termination: RunTermination
  finishRun(runId: string, status: FinishStatus, error?: string): Promise<void>
}

/**
 * Picks live runs back up after the service starts. A step that was running when the service
 * stopped goes back to pending, so handlers must be safe to run again. A run past its deadline
 * stops at its limit, and one that was cancelling finishes cancelling. Returns the runs to resume.
 */
export async function reconcileRuns({ state, termination, finishRun }: RecoveryServices, now = Date.now()): Promise<RunRecord[]> {
  const resumed: RunRecord[] = []
  for (const run of state.store.runsIn(['running', 'gated', 'cancelling'])) {
    if (run.deadlineAt != null && run.deadlineAt <= now) {
      await finishRun(run.id, 'safety-rail', 'Safety rail: workflow deadline exhausted before restart recovery.')
    } else if (run.status === 'cancelling') {
      await termination.cancel(run.id, run.error ?? 'Cancellation completed after restart.')
    } else {
      for (const step of state.steps(run.id)) {
        if (step.status === 'running') state.setStep(step.id, { status: 'pending', error: 'restarted: step re-queued after app restart' })
      }
      resumed.push(run)
    }
  }
  return resumed
}
