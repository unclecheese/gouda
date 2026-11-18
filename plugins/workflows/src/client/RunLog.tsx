import { createMemo, createSignal, Index, onCleanup, Show } from 'solid-js'
import { Button } from '@gouda/ui/kit.tsx'
import { LogHead, LogPart, LogScroll } from '@gouda/ui/log.tsx'
import type { WorkflowRunChanged, WorkflowRunDetail, WorkflowStep, WorkflowStepChanged, WorkflowStepEventMessage } from '../contract.ts'
import { orderSteps } from '../graph-order.ts'
import { isWorkflowStepEvent } from '../step-events.ts'
import type { WorkflowsApi } from './api.ts'
import { neverRan, runElapsed, statusLabel, statusTone, stepElapsed } from './run-display.ts'

/** What a finished step put out: a command's stdout, then its stderr. */
function finishedOutput(step: WorkflowStep): string {
  const output = step.structured as { stdout?: unknown; stderr?: unknown } | null
  if (!output || typeof output !== 'object') return ''
  return [output.stdout, output.stderr]
    .filter((text): text is string => typeof text === 'string')
    .map((text) => text.replace(/\n+$/, ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * A run as a log: each step it has started, in order, with what a command step put out, live while it runs, and why
 * a step failed. Output from before it was opened comes from the run's detail.
 */
export function RunLog(props: { api: WorkflowsApi; runId: string; onOpenRun(): void; onError(error: unknown): void }) {
  const [detail, setDetail] = createSignal<WorkflowRunDetail | null>(null)
  const [live, setLive] = createSignal<Record<string, string>>({})
  const [now, setNow] = createSignal(Date.now())
  const tick = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(tick))

  let generation = 0
  const load = async () => {
    const mine = ++generation
    try {
      const next = await props.api.get<WorkflowRunDetail>(`/v1/workflow-runs/${encodeURIComponent(props.runId)}`)
      if (mine !== generation) return
      setLive((had) => Object.fromEntries(next.steps.filter((step) => step.status === 'running').map((step) => [step.stepId, had[step.stepId] || step.liveOutput || ''])))
      setDetail(next)
    } catch (error) {
      if (mine === generation) props.onError(error)
    }
  }
  void load()
  const ours = (payload: { runId: string }) => payload.runId === props.runId
  onCleanup(props.api.on('workflows:run-changed', (payload: WorkflowRunChanged) => ours(payload) && void load()))
  onCleanup(props.api.on('workflows:step-changed', (payload: WorkflowStepChanged) => ours(payload) && void load()))
  onCleanup(props.api.on('workflows:step-event', (payload: WorkflowStepEventMessage) => {
    const event = payload.event
    if (!ours(payload) || !detail() || !isWorkflowStepEvent(event) || (event.type !== 'stdout' && event.type !== 'stderr')) return
    setLive((all) => ({ ...all, [payload.stepId]: (all[payload.stepId] ?? '') + event.text }))
  }))

  const steps = createMemo(() => {
    const run = detail()
    return run ? orderSteps(run.def, run.steps).map((row) => row.step).filter((step) => !neverRan(step)) : []
  })
  const text = (step: WorkflowStep) => (step.status === 'running' ? (live()[step.stepId] ?? '') : finishedOutput(step))

  return (
    <Show when={detail()}>
      {(run) => (
        <>
          <LogHead tone={statusTone(run().status)} title={run().name} meta={`${statusLabel(run().status)} · ${runElapsed(run(), now())}`}>
            <Button variant="quiet" icon="workflows" onClick={() => props.onOpenRun()}>open run</Button>
          </LogHead>
          <LogScroll label={`${run().name} log`}>
            <Index each={steps()}>
              {(step) => (
                <LogPart
                  tone={statusTone(step().status)}
                  title={step().name}
                  meta={[statusLabel(step().status), stepElapsed(step(), now())].filter(Boolean).join(' · ')}
                  text={text(step())}
                  error={step().status === 'running' ? null : step().error}
                />
              )}
            </Index>
          </LogScroll>
        </>
      )}
    </Show>
  )
}
