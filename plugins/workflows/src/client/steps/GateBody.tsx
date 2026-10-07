import { createSignal, Show } from 'solid-js'
import { Button, ConfirmButton } from '@gouda/ui/kit.tsx'
import type { WorkflowGateAnswer, WorkflowStep } from '../../contract.ts'
import { statusLabel } from '../run-display.ts'
import type { StepBodyProps } from './bodies.ts'

/** A gate that is no longer waiting, in a sentence. */
function gateOutcome(step: WorkflowStep): string {
  if (step.status === 'done') {
    return (step.result as { approved?: unknown } | null)?.approved === 'autonomous' ? 'Approved on its own, because this run skips approvals.' : 'Approved.'
  }
  if (step.status === 'failed') return 'Rejected.'
  return `${statusLabel(step.status)}.`
}

/** "Waiting for you" with Approve and Reject while the gate waits. Reject fails the run, so it takes a second press. */
export function GateBody(props: StepBodyProps) {
  const [busy, setBusy] = createSignal(false)
  const answer = async (approved: boolean) => {
    setBusy(true)
    try {
      await props.api.post(`/v1/workflow-runs/${encodeURIComponent(props.run.id)}/gate`, { stepId: props.step.stepId, approved } satisfies WorkflowGateAnswer)
    } catch (error) {
      props.onError(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={props.step.status === 'waiting-gate'} fallback={<p class="workflows-gate-outcome">{gateOutcome(props.step)}</p>}>
      <div class="workflows-gate">
        <p>Waiting for you.</p>
        <div class="workflows-gate-actions">
          <Button variant="filled" disabled={busy()} onClick={() => void answer(true)}>Approve</Button>
          <ConfirmButton variant="quiet" confirmLabel="Reject?" disabled={busy()} onConfirm={() => void answer(false)}>Reject</ConfirmButton>
        </div>
      </div>
    </Show>
  )
}
