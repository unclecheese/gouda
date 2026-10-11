import { createEffect, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { ApiError } from '@gouda/ui/errors.ts'
import { Alert, Badge, Button, Dialog, Icon, IconButton, StatusDot } from '@gouda/ui/kit.tsx'
import type {
  LoadedWorkflow, RunScheduleNow, WorkflowListing, WorkflowRef, WorkflowRun, WorkflowScheduleHistory, WorkflowTriggers, WorkflowTriggersChanged, WorkflowTriggerState, WorkflowValue,
} from '../contract.ts'
import { errorText, startRun, type WorkflowsApi } from './api.ts'
import { LAYER } from './layers.ts'
import { pressable } from './pressable.ts'
import { ago, statusLabel, statusTone } from './run-display.ts'
import { TriggerCause } from './run-parts.tsx'
import { NewWorkflowDialog } from './NewWorkflowDialog.tsx'
import { StartDialog } from './StartDialog.tsx'
import type { HostNavigation } from './steps/bodies.ts'
import { TriggerRows, type ScheduleActions } from './TriggerRows.tsx'
import './workflows.css'

const RECENT_RUNS = 10

const stepCount = (workflow: LoadedWorkflow) => `${workflow.steps.length} step${workflow.steps.length === 1 ? '' : 's'}`

/** The Workflows section: the workflows the selected worktree can run, from its checkout and the home folder, and recent runs everywhere. */
export function WorkflowsSection(props: {
  api: WorkflowsApi
  worktreeId: string | null
  /** The worktree's project, whose trigger switches the section shows. */
  projectId: string | null
  /** Where the host takes you: a run's worktree and its Workflows tool. */
  navigation: HostNavigation
}) {
  const [listing, setListing] = createSignal<WorkflowListing | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  const [starting, setStarting] = createSignal<LoadedWorkflow | null>(null)
  const [creating, setCreating] = createSignal(false)
  const [recent, setRecent] = createSignal<WorkflowRun[] | null>(null)
  const [recentFailed, setRecentFailed] = createSignal(false)
  const [triggers, setTriggers] = createSignal<WorkflowTriggers | null>(null)
  const [switching, setSwitching] = createSignal(false)
  const [confirming, setConfirming] = createSignal<WorkflowTriggerState | null>(null)
  let generation = 0
  let triggersGeneration = 0

  const refresh = async () => {
    const id = props.worktreeId
    const mine = ++generation
    if (!id) return
    setLoading(true)
    try {
      const next = await props.api.get<WorkflowListing>(`/v1/worktrees/${encodeURIComponent(id)}/workflows`)
      if (mine !== generation) return
      setListing(next)
      setError('')
    } catch (e) {
      if (mine === generation) setError(errorText(e))
    } finally {
      if (mine === generation) setLoading(false)
    }
  }
  // Without them the section still lists and runs workflows; only the switches are missing.
  const loadTriggers = async () => {
    const id = props.worktreeId
    const mine = ++triggersGeneration
    if (!id) return
    const next = await props.api.get<WorkflowTriggers>(`/v1/worktrees/${encodeURIComponent(id)}/workflow-triggers`).catch(() => null)
    if (mine === triggersGeneration) setTriggers(next)
  }
  createEffect(on(() => props.worktreeId, () => {
    setListing(null)
    setTriggers(null)
    setError('')
    void refresh()
    void loadTriggers()
  }))
  onCleanup(props.api.on('workflows:triggers-changed', (payload: WorkflowTriggersChanged) => {
    if (payload.projectId === props.projectId) void loadTriggers()
  }))

  /** Posts a change to the project's switches and shows what they are now. A refusal shows above the list. */
  const switchTriggers = async (path: string, body: object) => {
    const id = props.worktreeId
    if (!id) return
    setSwitching(true)
    try {
      const next = await props.api.post<WorkflowTriggers>(`/v1/worktrees/${encodeURIComponent(id)}/${path}`, body)
      ++triggersGeneration
      if (id === props.worktreeId) setTriggers(next)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSwitching(false)
    }
  }
  const switchTrigger = (trigger: WorkflowTriggerState, enabled: boolean) =>
    void switchTriggers('workflow-triggers', { workflowId: trigger.workflowId, triggerId: trigger.triggerId, enabled })
  const triggersOf = (workflowId: string) => triggers()?.triggers.filter((trigger) => trigger.workflowId === workflowId) ?? []
  const hasSchedules = () => triggers()?.triggers.some((trigger) => trigger.on === 'schedule') ?? false

  /** Runs a schedule now. While its last run is still going, that's asked about first. */
  const runNow = async (trigger: WorkflowTriggerState, ignoreLive = false) => {
    const id = props.worktreeId
    if (!id) return
    const body: RunScheduleNow = { workflowId: trigger.workflowId, triggerId: trigger.triggerId, ...(ignoreLive ? { ignoreLive } : {}) }
    try {
      await props.api.post(`/v1/worktrees/${encodeURIComponent(id)}/workflow-triggers/run-now`, body)
    } catch (e) {
      if (!ignoreLive && e instanceof ApiError && e.code === 'schedule_running') setConfirming(trigger)
      else setError(errorText(e))
    }
  }
  const schedules: ScheduleActions = {
    runNow: (trigger) => void runNow(trigger),
    history: (trigger) => {
      const query = new URLSearchParams({ workflowId: trigger.workflowId, triggerId: trigger.triggerId })
      return props.api.get<WorkflowScheduleHistory>(`/v1/worktrees/${encodeURIComponent(props.worktreeId ?? '')}/workflow-triggers/history?${query}`)
    },
    openRun: (worktreeId, runId) => open({ worktreeId, id: runId }),
  }
  const confirmedRunNow = (trigger: WorkflowTriggerState) => {
    setConfirming(null)
    void runNow(trigger, true)
  }
  const workflowName = (workflowId: string) => workflows().find((workflow) => workflow.id === workflowId)?.name ?? workflowId

  const loadRecent = () =>
    props.api.get<WorkflowRun[]>(`/v1/workflow-runs?limit=${RECENT_RUNS}`).then(
      (runs) => {
        setRecent(runs)
        setRecentFailed(false)
      },
      () => setRecentFailed(true),
    )
  void loadRecent()
  onCleanup(props.api.on('workflows:run-changed', () => void loadRecent()))
  // A deleted worktree takes its runs with it.
  onCleanup(props.api.on('worktrees:changed', () => void loadRecent()))

  const open = (run: Pick<WorkflowRun, 'id' | 'worktreeId'>) => props.navigation.openRun?.(run.worktreeId, run.id)
  const edit = ({ layer, file }: WorkflowRef) => props.worktreeId && props.navigation.editWorkflow?.(props.worktreeId, { layer, file })
  const editable = () => props.worktreeId != null && props.navigation.editWorkflow != null

  // Refusals land in the dialog, which stays open to fix them.
  const start = async (workflow: LoadedWorkflow, inputs: Record<string, WorkflowValue>) => {
    const worktreeId = props.worktreeId
    if (!worktreeId) return
    open(await startRun(props.api, worktreeId, workflow, inputs))
  }

  const workflows = () => listing()?.workflows ?? []
  const errors = () => listing()?.errors ?? []
  const count = () => workflows().length + errors().length

  return (
    <div class="workflows">
      <div class="main-header">
        <span class="main-title">Workflows</span>
        <Show when={listing()}><span class="workflows-count">{count()}</span></Show>
        <div class="main-header-right">
          <Show when={editable()}>
            <Button variant="quiet" icon="plus" onClick={() => setCreating(true)}>New workflow…</Button>
          </Show>
          <IconButton icon="refresh" title="Refresh" disabled={!props.worktreeId || loading()} onClick={() => void refresh()} />
        </div>
      </div>
      <p class="workflows-help">A workflow is a list of steps Gouda runs for you in a worktree.</p>
      <Show when={triggers()?.triggers.length}>
        <label class="g-check workflows-pause" title="Stops every trigger in this project from starting runs">
          <input
            type="checkbox"
            role="switch"
            checked={triggers()!.paused}
            disabled={switching()}
            onChange={(e) => void switchTriggers('workflow-triggers/pause', { paused: e.currentTarget.checked })}
          />
          Pause triggers
        </label>
      </Show>
      <Show when={hasSchedules()}>
        <p class="workflows-help">Schedules run while Gouda is open or in the menu bar. A missed slot runs once when the Mac wakes or Gouda opens.</p>
      </Show>
      <div class="workflows-scroll">
        <Show when={props.worktreeId} fallback={<p class="workflows-empty">Choose a project to see its workflows.</p>}>
          <Show when={error()}>{(message) => <div class="workflows-alert"><Alert>{message()}</Alert></div>}</Show>
          <Show when={count()} fallback={<Show when={!error()}><p class="workflows-empty">{loading() ? 'Loading…' : 'No workflows yet.'}</p></Show>}>
            <ul class="workflows-rows" aria-label="Workflows">
              <For each={workflows()}>
                {(workflow) => (
                  <>
                    <li class="workflows-row">
                      <Icon name="workflows" size={13} class="workflows-row-icon" />
                      <span class="workflows-row-name">{workflow.name}</span>
                      <span class="workflows-row-meta">
                        {stepCount(workflow)} · <span title={LAYER[workflow.layer].title}>{LAYER[workflow.layer].label}</span>
                      </span>
                      <Show when={editable()}>
                        <Button variant="quiet" icon="square-pen" onClick={() => edit(workflow)}>Edit</Button>
                      </Show>
                      <Button variant="quiet" icon="play" disabled={starting() != null} onClick={() => setStarting(workflow)}>Run…</Button>
                    </li>
                    <TriggerRows triggers={triggersOf(workflow.id)} disabled={switching()} onSwitch={switchTrigger} schedules={schedules} />
                  </>
                )}
              </For>
              <For each={errors()}>
                {(error) => (
                  <li class="workflows-row" data-error="">
                    <Icon name="alert" size={13} class="workflows-row-icon" />
                    <div class="workflows-row-text">
                      <span class="workflows-row-name">{error.file}</span>
                      <span class="workflows-row-reason">{error.message}</span>
                    </div>
                    <span class="workflows-row-meta">
                      <Badge tone="warn">Can't read</Badge>
                      <span title={LAYER[error.layer].title}>{LAYER[error.layer].label}</span>
                      <Show when={editable()}>
                        <Button variant="quiet" icon="square-pen" onClick={() => edit(error)}>Edit</Button>
                      </Show>
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
        <div class="workflows-heading">Recent runs</div>
        <Show when={!recentFailed()} fallback={<div class="workflows-alert"><Alert>Couldn't load recent runs.</Alert></div>}>
          <Show when={recent()?.length} fallback={<p class="workflows-empty">{recent() ? 'No runs yet.' : 'Loading…'}</p>}>
            <ul class="workflows-rows" aria-label="Recent runs">
              <For each={recent()}>
                {(run) => (
                  <li class="workflows-row workflows-recent" {...pressable(() => open(run))}>
                    <StatusDot tone={statusTone(run.status)} title={statusLabel(run.status)} />
                    <span class="workflows-row-name">{run.name}</span>
                    <span class="workflows-row-meta">
                      <TriggerCause trigger={run.trigger} />
                      <span>{props.navigation.worktreeName?.(run.worktreeId) ?? ''}</span>
                      <span>{statusLabel(run.status)}</span>
                      <span>{ago(run.createdAt, Date.now())}</span>
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
      </div>
      <Show when={starting()}>
        {(workflow) => <StartDialog workflow={workflow()} start={(inputs) => start(workflow(), inputs)} onClose={() => setStarting(null)} />}
      </Show>
      <Show when={confirming()}>
        {(trigger) => (
          <Dialog
            title={`Run ${workflowName(trigger().workflowId)} now?`}
            onClose={() => setConfirming(null)}
            footer={
              <>
                <Button onClick={() => setConfirming(null)}>Cancel</Button>
                <Button variant="filled" onClick={() => confirmedRunNow(trigger())}>Run anyway</Button>
              </>
            }
          >
            <p>Its last scheduled run is still going. Run it again anyway?</p>
          </Dialog>
        )}
      </Show>
      <Show when={creating() && props.worktreeId}>
        {(worktreeId) => <NewWorkflowDialog api={props.api} worktreeId={worktreeId()} onCreated={(source, description) => (description ? props.navigation.draftWorkflow?.(worktreeId(), source, description) : edit(source))} onClose={() => setCreating(false)} />}
      </Show>
    </div>
  )
}
