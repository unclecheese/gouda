import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { ApiError } from '@gouda/ui/errors.ts'
import { Alert, Button, ConfirmButton, EmptyState, StatusDot } from '@gouda/ui/kit.tsx'
import type {
  StepKindDescription,
  WorkflowCatalog,
  WorkflowRun,
  WorkflowRunChanged,
  WorkflowRunDetail,
  WorkflowStep,
  WorkflowStepChanged,
  WorkflowStepEventMessage,
} from '../contract.ts'
import { orderSteps } from '../graph-order.ts'
import { isWorkflowStepEvent } from '../step-events.ts'
import { BUILTIN_STEP_DESCRIPTIONS } from '../step-fields.ts'
import { errorText, type WorkflowsApi } from './api.ts'
import { pressable } from './pressable.ts'
import { ago, formatUsage, isLiveRun, isLiveStep, isRetryable, neverRan, outputText, runElapsed, shownStatus, statusLabel, statusTone, stepElapsed, usageDetail } from './run-display.ts'
import { StepDetail } from './StepDetail.tsx'
import type { StepSessions } from './steps/bodies.ts'
import { rememberedRun, rememberRun } from './view-state.ts'
import './workflows.css'

/** How much streamed output each step keeps. A command that prints a megabyte is still one whose tail you want to read. */
const TAIL_CHARS = 4000

/** How long a reread of the run waits for the rest of a burst of changes, such as a tree's steps all moving at once. */
const RELOAD_MS = 100

/** The step to show before anyone picks one: whatever needs attention, else whatever ran last. */
function defaultStep(steps: readonly WorkflowStep[]): WorkflowStep | undefined {
  return steps.find(isLiveStep) ?? steps.find(isRetryable) ?? steps.findLast((step) => !neverRan(step)) ?? steps[0]
}

type WorkflowsToolProps = {
  api: WorkflowsApi
  worktreeId: string
  sessions?: StepSessions
  /** Shows a run in another worktree. */
  onOpenRun?(worktreeId: string, runId: string): void
  /** A worktree's name, for the ones steps made. */
  worktreeName?(worktreeId: string): string | undefined
  /** Goes to another worktree. */
  onOpenWorktree?(worktreeId: string): void
  onError(error: unknown): void
}

/** A worktree's Workflows tool: its runs newest first, the selected run's steps, and one step's detail. */
export function WorkflowsTool(props: WorkflowsToolProps) {
  const [runs, setRuns] = createSignal<WorkflowRun[] | null>(null)
  const [selectedRunId, setSelectedRunId] = createSignal<string | null>(null)
  const [detail, setDetail] = createSignal<WorkflowRunDetail | null>(null)
  const [chosenStepId, setChosenStepId] = createSignal<string | null>(null)
  const [tails, setTails] = createSignal<Record<string, string>>({})
  const [kinds, setKinds] = createSignal<Record<string, StepKindDescription>>({})
  const [busy, setBusy] = createSignal(false)
  const [actionError, setActionError] = createSignal<string | null>(null)
  // Why archiving the run's worktrees was refused: the ones with uncommitted changes.
  const [archiveRefusal, setArchiveRefusal] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())
  const ticker = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(ticker))

  props.api.get<WorkflowCatalog>('/v1/workflows/catalog').then(
    (catalog) => setKinds(Object.fromEntries(catalog.kinds.map((kind) => [kind.id, kind.describe]))),
    () => {},
  )
  const describe = (kind: string): StepKindDescription | undefined => kinds()[kind] ?? BUILTIN_STEP_DESCRIPTIONS[kind]
  const shown = (step: WorkflowStep) => shownStatus(step, props.sessions?.list())

  let runsGeneration = 0
  const loadRuns = async () => {
    const mine = ++runsGeneration
    try {
      const list = await props.api.get<WorkflowRun[]>(`/v1/worktrees/${encodeURIComponent(props.worktreeId)}/workflow-runs`)
      if (mine !== runsGeneration) return
      setRuns(list)
      const current = selectedRunId() ?? rememberedRun(props.worktreeId)
      setSelectedRunId(list.some((run) => run.id === current) ? current! : (list[0]?.id ?? null))
    } catch (error) {
      if (mine === runsGeneration) {
        setRuns([])
        props.onError(error)
      }
    }
  }

  let detailGeneration = 0
  const loadDetail = async (runId: string) => {
    const mine = ++detailGeneration
    try {
      const next = await props.api.get<WorkflowRunDetail>(`/v1/workflow-runs/${encodeURIComponent(runId)}`)
      if (mine === detailGeneration && selectedRunId() === runId) setDetail(next)
    } catch (error) {
      if (mine === detailGeneration) props.onError(error)
    }
  }

  let reload: ReturnType<typeof setTimeout> | undefined
  const reloadDetail = () => {
    reload ??= setTimeout(() => {
      reload = undefined
      const selected = selectedRunId()
      if (selected) void loadDetail(selected)
    }, RELOAD_MS)
  }
  onCleanup(() => clearTimeout(reload))

  createEffect(on(() => props.worktreeId, () => {
    setRuns(null)
    setSelectedRunId(null)
    void loadRuns()
  }))
  createEffect(on(selectedRunId, (runId) => {
    setDetail(null)
    setChosenStepId(null)
    setTails({})
    setActionError(null)
    setArchiveRefusal(null)
    if (!runId) return
    rememberRun(props.worktreeId, runId)
    void loadDetail(runId)
  }))

  // The spend of every run below a run shows in it, so a change anywhere in its tree redraws it.
  const showsRun = ({ runId, rootRunId }: { runId: string; rootRunId: string }) => {
    const shown = detail()
    return runId === selectedRunId() || (shown != null && rootRunId === (shown.rootRunId ?? shown.id))
  }
  onCleanup(props.api.on('workflows:run-changed', (payload: WorkflowRunChanged) => {
    if (payload.worktreeId === props.worktreeId) void loadRuns()
    if (showsRun(payload)) reloadDetail()
  }))
  onCleanup(props.api.on('workflows:step-changed', (payload: WorkflowStepChanged) => {
    if (showsRun(payload)) reloadDetail()
  }))
  onCleanup(props.api.on('workflows:step-event', (payload: WorkflowStepEventMessage) => {
    const event = payload.event
    if (payload.runId !== selectedRunId() || !isWorkflowStepEvent(event) || (event.type !== 'stdout' && event.type !== 'stderr')) return
    setTails((all) => ({ ...all, [payload.stepId]: ((all[payload.stepId] ?? '') + event.text).slice(-TAIL_CHARS) }))
  }))

  const selectedRun = createMemo(() => runs()?.find((run) => run.id === selectedRunId()))
  // The detail is reread as each step moves, and the list only as the run does, so the detail's spend is the fresher.
  const runUsage = (run: WorkflowRun) => (detail()?.id === run.id ? detail()!.usage : run.usage)
  const runBudget = (run: WorkflowRun) => (detail()?.id === run.id ? detail()!.def.budget : undefined)
  const steps = () => detail()?.steps ?? []
  const rows = createMemo(() => {
    const current = detail()
    return current ? orderSteps(current.def, current.steps) : []
  })
  const outputs = createMemo(() => Object.entries(detail()?.outputs ?? {}))
  const stepName = (stepId: string) => steps().find((candidate) => candidate.stepId === stepId)?.name ?? stepId
  /** How far a For-each has got, "2 of 5 done", once it has started its children. */
  const progress = (step: WorkflowStep) => {
    const children = step.kind === 'for-each' ? (detail()?.children ?? []).filter((child) => child.stepId === step.stepId) : []
    return children.length ? `${children.filter((child) => child.status === 'done').length} of ${children.length} done` : ''
  }
  const step = createMemo(() => steps().find((candidate) => candidate.stepId === chosenStepId()) ?? defaultStep(rows().map((row) => row.step)))
  createEffect(on(() => step()?.stepId, () => setActionError(null), { defer: true }))

  /** Posts an action on the selected run, then redraws it. Throws when it is refused, or when no run is selected. */
  const post = async (action: 'cancel' | 'kill' | 'retry', body: { stepId?: string; prompt?: string }) => {
    const runId = selectedRunId()
    if (!runId) throw new Error('Choose a run first.')
    setBusy(true)
    setActionError(null)
    try {
      await props.api.post(`/v1/workflow-runs/${encodeURIComponent(runId)}/${action}`, body)
      if (selectedRunId() === runId) void loadDetail(runId)
    } finally {
      setBusy(false)
    }
  }

  /** Cancel, kill or retry. A refusal shows beside the step. */
  const act = async (action: 'cancel' | 'kill' | 'retry', stepId?: string) => {
    const runId = selectedRunId()
    try {
      await post(action, stepId ? { stepId } : {})
    } catch (error) {
      if (selectedRunId() === runId) setActionError(errorText(error))
    }
  }

  /** Shows a run: here when it's this worktree's, else wherever the host takes it. */
  const openRun = (worktreeId: string, runId: string) => {
    if (worktreeId === props.worktreeId) setSelectedRunId(runId)
    else props.onOpenRun?.(worktreeId, runId)
  }

  /** Archives the worktrees the run's tree made. Uncommitted changes refuse it until `force`, and the refusal shows above the footer. */
  const archiveWorktrees = async (force: boolean) => {
    const runId = selectedRunId()
    if (!runId) return
    setBusy(true)
    setArchiveRefusal(null)
    try {
      const next = await props.api.post<WorkflowRunDetail>(`/v1/workflow-runs/${encodeURIComponent(runId)}/archive-worktrees`, force ? { force } : {})
      if (selectedRunId() === runId) setDetail(next)
    } catch (error) {
      if (selectedRunId() !== runId) return
      if (error instanceof ApiError && error.code === 'worktree_dirty') setArchiveRefusal(error.message)
      else props.onError(error)
    } finally {
      setBusy(false)
    }
  }
  const madeWorktrees = (run: WorkflowRun) => (detail()?.id === run.id && !isLiveRun(run) ? detail()!.worktrees.length : 0)

  /** Retry with an edited prompt. A refusal is the dialog's to show, so it throws. */
  const retryWithPrompt = (stepId: string, prompt: string) => post('retry', { stepId, prompt })

  return (
    <div class="workflows-tool">
      <div class="workflows-tool-list">
        <Show when={runs()} fallback={<p class="workflows-empty">Loading…</p>}>
          <Show when={runs()!.length} fallback={<p class="workflows-empty">No runs on this worktree.</p>}>
            <div class="workflows-heading">Runs <span class="workflows-count">{runs()!.length}</span></div>
            <ul class="workflows-rows workflows-runs" aria-label="Workflow runs">
              <For each={runs()}>
                {(run) => (
                  <li class="workflows-row" data-selected={run.id === selectedRunId() ? '' : undefined} {...pressable(() => setSelectedRunId(run.id))}>
                    <StatusDot tone={statusTone(run.status)} title={statusLabel(run.status)} />
                    <span class="workflows-row-name">{run.name}</span>
                    <span class="workflows-row-meta">
                      <Show when={run.trigger}>{(trigger) => <span class="workflows-cause" title="Started by a trigger">{trigger().cause}</span>}</Show>
                      <span>{ago(run.createdAt, now())}</span>
                    </span>
                  </li>
                )}
              </For>
            </ul>
            <Show when={detail()}>
              <Show when={detail()?.parent}>
                {(parent) => (
                  <p class="workflows-lineage">
                    {'Started by '}
                    <button type="button" class="workflows-link" onClick={() => openRun(parent().worktreeId, parent().runId)}>{parent().name}</button>
                    {` · ${parent().stepName}`}
                  </p>
                )}
              </Show>
              <div class="workflows-heading">Steps <span class="workflows-count">{steps().length}</span></div>
              <ul class="workflows-rows workflows-steps" aria-label="Workflow steps">
                <For each={rows()}>
                  {(row) => (
                    <li
                      class="workflows-row"
                      style={{ '--depth': String(row.depth) }}
                      title={row.parents.length > 1 ? `Waits on ${row.parents.map(stepName).join(', ')}` : (describe(row.step.kind)?.label ?? row.step.kind)}
                      data-selected={row.step.stepId === step()?.stepId ? '' : undefined}
                      {...pressable(() => setChosenStepId(row.step.stepId))}
                    >
                      <StatusDot tone={statusTone(shown(row.step))} />
                      <span class="workflows-row-name">{row.step.name}</span>
                      <span class="workflows-row-meta">
                        <Show when={row.parents.length > 1}><span class="workflows-join">{`⇐ ${row.parents.length}`}</span></Show>
                        <Show when={progress(row.step)} fallback={<Show when={row.step.status !== 'done'}><span class="workflows-status">{statusLabel(shown(row.step))}</span></Show>}>
                          {(text) => <span class="workflows-status" title={statusLabel(shown(row.step))}>{text()}</span>}
                        </Show>
                        <span>{stepElapsed(row.step, now())}</span>
                      </span>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={outputs().length}>
                <div class="workflows-heading">Outputs <span class="workflows-count">{outputs().length}</span></div>
                <ul class="workflows-rows workflows-outputs" aria-label="Run outputs">
                  <For each={outputs()}>
                    {([name, value]) => (
                      <li class="workflows-output">
                        <span class="workflows-output-name">{name}</span>
                        <span class="workflows-output-value">{outputText(value)}</span>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Show>
          </Show>
        </Show>
        <Show when={archiveRefusal()}>
          {(message) => (
            <div class="workflows-archive-alert">
              <Alert tone="warn" title="Uncommitted changes" actions={<Button variant="danger" disabled={busy()} onClick={() => void archiveWorktrees(true)}>Archive anyway</Button>}>
                {`${message()} Archiving deletes them.`}
              </Alert>
            </div>
          )}
        </Show>
        <Show when={selectedRun()}>
          {(run) => (
            <div class="workflows-footer" aria-label="Run status">
              <StatusDot tone={statusTone(run().status)} />
              <span>{statusLabel(run().status)}</span>
              <Show when={run().trigger}>{(trigger) => <span class="workflows-cause">{`Triggered: ${trigger().cause}`}</span>}</Show>
              <Show when={formatUsage(runUsage(run()), runBudget(run()))}>
                {(usage) => <span class="workflows-footer-usage" title={usageDetail(runUsage(run()), runBudget(run()))}>{usage()}</span>}
              </Show>
              <span class="workflows-footer-elapsed">{runElapsed(run(), now())}</span>
              <Show when={isLiveRun(run())}>
                <ConfirmButton variant="quiet" confirmLabel="Cancel run?" disabled={busy()} onConfirm={() => void act('cancel')}>Cancel run</ConfirmButton>
              </Show>
              <Show when={madeWorktrees(run())}>
                {(count) => (
                  <ConfirmButton variant="quiet" confirmLabel={`Archive ${count()} ${count() === 1 ? 'worktree' : 'worktrees'}?`} disabled={busy()} onConfirm={() => void archiveWorktrees(false)}>
                    Archive child worktrees
                  </ConfirmButton>
                )}
              </Show>
            </div>
          )}
        </Show>
      </div>
      <div class="workflows-tool-detail">
        <Show when={detail()} fallback={<EmptyState icon="workflows" title="No run selected" body="Start one from the Workflows section." />}>
          {(current) => (
            <StepDetail
              api={props.api}
              run={current()}
              step={step()}
              tail={tails()[step()?.stepId ?? ''] ?? ''}
              now={now()}
              describe={describe}
              busy={busy()}
              error={actionError()}
              onKill={(stepId) => void act('kill', stepId)}
              onRetry={(stepId) => void act('retry', stepId)}
              onRetryWithPrompt={retryWithPrompt}
              sessions={props.sessions}
              openRun={openRun}
              worktreeName={props.worktreeName}
              openWorktree={props.onOpenWorktree}
              onError={props.onError}
            />
          )}
        </Show>
      </div>
    </div>
  )
}
