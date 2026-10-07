import { Show } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import { Alert, EmptyState, StatusDot } from '@gouda/ui/kit.tsx'
import type { WorkflowRunDetail, WorkflowStep } from '../contract.ts'
import type { WorkflowsApi } from './api.ts'
import { statusLabel, statusTone, stepElapsed } from './run-display.ts'
import { stepBody, type StepSessions } from './steps/bodies.ts'

/** What a stopped step's error is headed with: its status as a sentence. */
const STOPPED_TITLE: Record<string, string> = {
  failed: 'This step failed', 'safety-rail': 'This step stopped at a limit', cancelled: 'This step was cancelled',
}

/** One step: what it is, where it stands, and what it's doing, drawn by its kind. */
export function StepDetail(props: {
  api: WorkflowsApi
  run: WorkflowRunDetail
  step: WorkflowStep | undefined
  tail: string
  now: number
  kindLabel(kind: string): string
  sessions?: StepSessions
  onError(error: unknown): void
}) {
  return (
    <Show when={props.step} fallback={<EmptyState icon="workflows" title="No step selected" body="Choose a step to see what it's doing." />}>
      {(step) => (
        <div class="workflows-step">
          <div class="workflows-step-head">
            <StatusDot tone={statusTone(step().status)} />
            <span class="workflows-step-name">{step().name}</span>
            <span class="workflows-step-kind">{props.kindLabel(step().kind)}</span>
            <span class="workflows-step-meta">{[statusLabel(step().status), stepElapsed(step(), props.now)].filter(Boolean).join(' · ')}</span>
          </div>
          <Show when={step().error && STOPPED_TITLE[step().status]}>
            {(title) => <div class="workflows-step-alert"><Alert title={title()}>{step().error}</Alert></div>}
          </Show>
          <div class="workflows-step-body">
            <Dynamic component={stepBody(step().kind)} api={props.api} run={props.run} step={step()} tail={props.tail} sessions={props.sessions} onError={props.onError} />
          </div>
        </div>
      )}
    </Show>
  )
}
