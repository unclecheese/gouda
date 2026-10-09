import { createSignal, Show } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import { Alert, Button, EmptyState, StatusDot } from '@gouda/ui/kit.tsx'
import { UsageLine } from '@gouda/ui/usage.tsx'
import type { StepKindDescription, WorkflowRunDetail, WorkflowStep, WorkflowStepStatus } from '../contract.ts'
import type { WorkflowStepEventBody } from '../step-events.ts'
import type { WorkflowsApi } from './api.ts'
import { RetryPromptDialog } from './RetryPromptDialog.tsx'
import { isRetryable, shownStatus, statusLabel, statusTone, stepElapsed } from './run-display.ts'
import { stepBody, type HostNavigation, type StepSessions } from './steps/bodies.ts'
import { WorktreeLink } from './steps/WorktreeLink.tsx'

/** What a stopped step's error is headed with, its status as a sentence, and the tone it shows in. */
const STOPPED: Partial<Record<WorkflowStepStatus, { title: string; tone: 'warn' | 'danger' }>> = {
  failed: { title: 'This step failed', tone: 'danger' },
  'safety-rail': { title: 'This step stopped at a limit', tone: 'danger' },
  cancelled: { title: 'This step was cancelled', tone: 'danger' },
  'completed-with-failures': { title: 'This step finished with failures', tone: 'warn' },
}

type StepDetailProps = {
  api: WorkflowsApi
  run: WorkflowRunDetail
  step: WorkflowStep | undefined
  tail: string
  progress?: WorkflowStepEventBody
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
  navigation: HostNavigation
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
          <UsageLine class="workflows-step-usage" usage={spent(step())} limits={budget(step())} />
          <Show when={step().worktreeId}>
            {(worktreeId) => (
              <div class="workflows-step-worktree">
                {'Works in '}
                <WorktreeLink worktreeId={worktreeId()} navigation={props.navigation} />
              </div>
            )}
          </Show>
          <Show when={props.error}>
            {(message) => <div class="workflows-step-alert"><Alert tone="danger">{message()}</Alert></div>}
          </Show>
          <Show when={step().error ? STOPPED[step().status] : undefined}>
            {(stopped) => (
              <div class="workflows-step-alert">
                <Alert tone={stopped().tone} title={stopped().title}>{step().error}</Alert>
              </div>
            )}
          </Show>
          <div class="workflows-step-body">
            <Dynamic component={stepBody(props.describe(step().kind)?.body)} api={props.api} run={props.run} step={step()} tail={props.tail} progress={props.progress} now={props.now} sessions={props.sessions} navigation={props.navigation} onError={props.onError} />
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
