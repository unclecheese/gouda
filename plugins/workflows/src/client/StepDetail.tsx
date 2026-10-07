import { createSignal, Show } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import { Alert, Button, EmptyState, StatusDot } from '@gouda/ui/kit.tsx'
import type { WorkflowRunDetail, WorkflowStep } from '../contract.ts'
import type { WorkflowsApi } from './api.ts'
import { RetryPromptDialog } from './RetryPromptDialog.tsx'
import { statusLabel, statusTone, stepElapsed } from './run-display.ts'
import { stepBody, type StepSessions } from './steps/bodies.ts'

/** What a stopped step's error is headed with: its status as a sentence. */
const STOPPED_TITLE: Record<string, string> = {
  failed: 'This step failed', 'safety-rail': 'This step stopped at a limit', cancelled: 'This step was cancelled',
}

const RETRYABLE = new Set(['failed', 'safety-rail'])

type StepDetailProps = {
  api: WorkflowsApi
  run: WorkflowRunDetail
  step: WorkflowStep | undefined
  tail: string
  now: number
  kindLabel(kind: string): string
  /** Whether a kind runs an agent, and so can be retried with an edited prompt. */
  runsAgent(kind: string): boolean
  busy: boolean
  /** Why the last action on this step was refused. */
  error: string | null
  onKill(stepId: string): void
  onRetry(stepId: string): void
  /** Throws when the retry is refused, so the dialog can say why. */
  onRetryWithPrompt(stepId: string, prompt: string): Promise<void>
  sessions?: StepSessions
  onError(error: unknown): void
}

/** One step: what it is, where it stands, and what it's doing, drawn by its kind. */
export function StepDetail(props: StepDetailProps) {
  const [editing, setEditing] = createSignal<string | null>(null)
  const frozenPrompt = (stepId: string) => props.run.def.steps.find((def) => def.id === stepId)?.prompt ?? ''

  return (
    <Show when={props.step} fallback={<EmptyState icon="workflows" title="No step selected" body="Choose a step to see what it's doing." />}>
      {(step) => (
        <div class="workflows-step">
          <div class="workflows-step-head">
            <StatusDot tone={statusTone(step().status)} />
            <span class="workflows-step-name">{step().name}</span>
            <span class="workflows-step-kind">{props.kindLabel(step().kind)}</span>
            <span class="workflows-step-meta">{[statusLabel(step().status), stepElapsed(step(), props.now)].filter(Boolean).join(' · ')}</span>
            <Show when={step().status === 'running'}>
              <Button variant="danger" disabled={props.busy} onClick={() => props.onKill(step().stepId)}>Stop step</Button>
            </Show>
            <Show when={RETRYABLE.has(step().status)}>
              <Show when={props.runsAgent(step().kind)}>
                <Button disabled={props.busy} onClick={() => setEditing(step().stepId)}>Edit prompt and retry</Button>
              </Show>
              <Button variant="filled" disabled={props.busy} onClick={() => props.onRetry(step().stepId)}>Retry</Button>
            </Show>
          </div>
          <Show when={props.error}>
            {(message) => <div class="workflows-step-alert"><Alert tone="danger">{message()}</Alert></div>}
          </Show>
          <Show when={step().error && STOPPED_TITLE[step().status]}>
            {(title) => <div class="workflows-step-alert"><Alert title={title()}>{step().error}</Alert></div>}
          </Show>
          <div class="workflows-step-body">
            <Dynamic component={stepBody(step().kind)} api={props.api} run={props.run} step={step()} tail={props.tail} sessions={props.sessions} onError={props.onError} />
          </div>
          <Show when={editing()}>
            {(stepId) => (
              <RetryPromptDialog
                prompt={frozenPrompt(stepId())}
                retry={(prompt) => props.onRetryWithPrompt(stepId(), prompt)}
                onClose={() => setEditing(null)}
              />
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
