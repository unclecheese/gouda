import { createSignal, Show } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import { Alert, Button, EmptyState, StatusDot } from '@gouda/ui/kit.tsx'
import type { StepKindDescription, WorkflowRunDetail, WorkflowStep, WorkflowStepStatus } from '../contract.ts'
import type { WorkflowsApi } from './api.ts'
import { RetryPromptDialog } from './RetryPromptDialog.tsx'
import { formatUsage, isRetryable, shownStatus, statusLabel, statusTone, stepElapsed, usageDetail } from './run-display.ts'
import { stepBody, type StepSessions } from './steps/bodies.ts'
import { WorktreeLink } from './steps/WorktreeLink.tsx'

/** What a stopped step's error is headed with: its status as a sentence. */
const STOPPED_TITLE: Partial<Record<WorkflowStepStatus, string>> = {
  failed: 'This step failed', 'safety-rail': 'This step stopped at a limit', cancelled: 'This step was cancelled',
  'completed-with-failures': 'This step finished with failures',
}

type StepDetailProps = {
  api: WorkflowsApi
  run: WorkflowRunDetail
  step: WorkflowStep | undefined
  tail: string
  now: number
  /** How a kind describes itself: its label, whether it runs an agent, and the body that draws it. */
  describe(kind: string): StepKindDescription | undefined
  busy: boolean
  /** Why the last action on this step was refused. */
  error: string | null
  onKill(stepId: string): void
  onRetry(stepId: string): void
  /** Throws when the retry is refused, so the dialog can say why. */
  onRetryWithPrompt(stepId: string, prompt: string): Promise<void>
  sessions?: StepSessions
  openRun?(worktreeId: string, runId: string): void
  worktreeName?(worktreeId: string): string | undefined
  openWorktree?(worktreeId: string): void
  onError(error: unknown): void
}

/** One step: what it is, where it stands, and what it's doing, drawn by its kind. */
export function StepDetail(props: StepDetailProps) {
  const [editing, setEditing] = createSignal<string | null>(null)
  const frozenDef = (stepId: string) => props.run.def.steps.find((def) => def.id === stepId)
  const frozenPrompt = (stepId: string) => frozenDef(stepId)?.prompt ?? ''
  const budget = (step: WorkflowStep) => frozenDef(step.stepId)?.budget
  // A step's budget holds each attempt, so its line reads against the attempt it is on.
  const spent = (step: WorkflowStep) => step.attemptUsage ?? step.usage
  const shown = (step: WorkflowStep) => shownStatus(step, props.sessions?.list())

  return (
    <Show when={props.step} fallback={<EmptyState icon="workflows" title="No step selected" body="Choose a step to see what it's doing." />}>
      {(step) => (
        <div class="workflows-step">
          <div class="workflows-step-head">
            <StatusDot tone={statusTone(shown(step()))} />
            <span class="workflows-step-name">{step().name}</span>
            <span class="workflows-step-kind">{props.describe(step().kind)?.label ?? step().kind}</span>
            <span class="workflows-step-meta">{[statusLabel(shown(step())), stepElapsed(step(), props.now)].filter(Boolean).join(' · ')}</span>
            <Show when={step().status === 'running'}>
              <Button variant="danger" disabled={props.busy} onClick={() => props.onKill(step().stepId)}>Stop step</Button>
            </Show>
            <Show when={isRetryable(step())}>
              <Show when={props.describe(step().kind)?.runsAgent}>
                <Button disabled={props.busy} onClick={() => setEditing(step().stepId)}>Edit prompt and retry</Button>
              </Show>
              <Button variant="filled" disabled={props.busy} onClick={() => props.onRetry(step().stepId)}>Retry</Button>
            </Show>
          </div>
          <Show when={formatUsage(spent(step()), budget(step()))}>
            {(usage) => <div class="workflows-step-usage" title={usageDetail(spent(step()), budget(step()))}>{usage()}</div>}
          </Show>
          <Show when={step().worktreeId}>
            {(worktreeId) => (
              <div class="workflows-step-worktree">
                {'Works in '}
                <WorktreeLink worktreeId={worktreeId()} name={props.worktreeName} open={props.openWorktree} />
              </div>
            )}
          </Show>
          <Show when={props.error}>
            {(message) => <div class="workflows-step-alert"><Alert tone="danger">{message()}</Alert></div>}
          </Show>
          <Show when={step().error && STOPPED_TITLE[step().status]}>
            {(title) => (
              <div class="workflows-step-alert">
                <Alert tone={step().status === 'completed-with-failures' ? 'warn' : 'danger'} title={title()}>{step().error}</Alert>
              </div>
            )}
          </Show>
          <div class="workflows-step-body">
            <Dynamic component={stepBody(props.describe(step().kind)?.body)} api={props.api} run={props.run} step={step()} tail={props.tail} sessions={props.sessions} openRun={props.openRun} worktreeName={props.worktreeName} openWorktree={props.openWorktree} onError={props.onError} />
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
