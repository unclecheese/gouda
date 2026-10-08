import { LIVE_RUN, type FinishStatus } from '../../statuses.ts'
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
 * stopped goes back to pending, so handlers must be safe to run again, and so does a step waiting on
 * a child run its dispatch never started, for its handler to carry the dispatch on. A run past its
 * deadline stops at its limit, and one that was cancelling finishes cancelling. The turns the last
 * service reserved and never settled are let go. Returns the runs to resume.
 */
export async function reconcileRuns({ state, termination, finishRun }: RecoveryServices, now = Date.now()): Promise<RunRecord[]> {
  const resumed: RunRecord[] = []
  for (const listed of state.liveRuns()) {
    // Stopping a run earlier in the sweep stops its children too.
    const run = state.run(listed.id)
    if (!run || !LIVE_RUN.has(run.status)) continue
    if (run.deadlineAt != null && run.deadlineAt <= now) {
      await finishRun(run.id, 'safety-rail', 'Safety rail: workflow deadline exhausted before restart recovery.')
    } else if (run.status === 'cancelling') {
      await termination.cancel(run.id, run.error ?? 'Cancellation completed after restart.')
    } else {
      for (const step of state.steps(run.id)) {
        const unstarted = step.status === 'waiting-children'
          && state.dispatches.list(run.id, step.stepId).some((dispatch) => dispatch.state !== 'terminal' && !state.run(dispatch.childRunId))
        if (step.status === 'running' || unstarted) state.setStep(step.id, { status: 'pending', error: 'restarted: step re-queued after app restart' })
      }
      resumed.push(run)
    }
  }
  state.turns.releaseStale()
  return resumed
}
