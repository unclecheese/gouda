import { createEffect, createSignal, For, on, Show } from 'solid-js'
import { Alert, Badge, Icon, IconButton } from '@gouda/ui/kit.tsx'
import type { LoadedWorkflow, WorkflowLayer, WorkflowListing } from '../contract.ts'
import { errorText, type WorkflowsApi } from './api.ts'
import './workflows.css'

const LAYER: Record<WorkflowLayer, { label: string; title: string }> = {
  repo: { label: 'repo', title: 'Saved in the repository' },
  user: { label: 'personal', title: 'Saved on this computer' },
}

const stepCount = (workflow: LoadedWorkflow) => `${workflow.steps.length} step${workflow.steps.length === 1 ? '' : 's'}`

/** The Workflows section: the workflows the selected worktree can run, from its checkout and the home folder. */
export function WorkflowsSection(props: { api: WorkflowsApi; worktreeId: string | null }) {
  const [listing, setListing] = createSignal<WorkflowListing | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  let generation = 0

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
  createEffect(on(() => props.worktreeId, () => {
    setListing(null)
    setError('')
    void refresh()
  }))

  const workflows = () => listing()?.workflows ?? []
  const errors = () => listing()?.errors ?? []
  const count = () => workflows().length + errors().length

  return (
    <div class="workflows">
      <div class="main-header">
        <span class="main-title">Workflows</span>
        <Show when={listing()}><span class="workflows-count">{count()}</span></Show>
        <div class="main-header-right">
          <IconButton icon="refresh" title="Refresh" disabled={!props.worktreeId || loading()} onClick={() => void refresh()} />
        </div>
      </div>
      <p class="workflows-help">A workflow is a list of steps Gouda runs for you in a worktree.</p>
      <Show when={props.worktreeId} fallback={<p class="workflows-empty">Choose a project to see its workflows.</p>}>
        <Show when={error()}>{(message) => <div class="workflows-alert"><Alert>{message()}</Alert></div>}</Show>
        <Show when={count()} fallback={<Show when={!error()}><p class="workflows-empty">{loading() ? 'Loading…' : 'No workflows yet.'}</p></Show>}>
          <ul class="workflows-rows" aria-label="Workflows">
            <For each={workflows()}>
              {(workflow) => (
                <li class="workflows-row">
                  <Icon name="workflows" size={13} class="workflows-row-icon" />
                  <span class="workflows-row-name">{workflow.name}</span>
                  <span class="workflows-row-meta">
                    {stepCount(workflow)} · <span title={LAYER[workflow.layer].title}>{LAYER[workflow.layer].label}</span>
                  </span>
                </li>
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
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </div>
  )
}
