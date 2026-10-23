import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Button, EmptyState, Spinner } from '@gouda/ui/kit.tsx'
import type { StackMeasureRun, StackMeasureSettings } from '../../contract.ts'
import { MeasureChart } from './MeasureChart.tsx'
import type { StacksApi } from './api.ts'
import './stacks.css'

const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/**
 * Measure across the stack, for the stack's top worktree: the project's measure command, the button that runs it on
 * every branch, and the chart of the run picked, the newest by default, which fills in as samples arrive.
 */
export function StackMeasureView(props: { api: StacksApi; projectId: string; worktreeId: string; onOpenSettings(): void }) {
  const [settings, setSettings] = createSignal<StackMeasureSettings | null>(null)
  const [runs, setRuns] = createSignal<StackMeasureRun[] | null>(null)
  const [picked, setPicked] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [asking, setAsking] = createSignal(false)
  const fail = (e: unknown) => setError(messageOf(e))

  props.api.get<StackMeasureSettings>(`/v1/projects/${props.projectId}/stack-measure`).then(setSettings, fail)
  props.api.get<StackMeasureRun[]>(`/v1/worktrees/${props.worktreeId}/stack/measures`).then(setRuns, fail)
  const upsert = (run: StackMeasureRun) => setRuns((list) => [run, ...(list ?? []).filter((each) => each.id !== run.id)].sort((a, b) => b.startedAt - a.startedAt))
  onCleanup(props.api.on('github:stack-measure', (run: StackMeasureRun) => {
    if (run.worktreeId === props.worktreeId || runs()?.some((each) => each.stackId === run.stackId && each.projectId === run.projectId)) upsert(run)
  }))

  const shown = createMemo(() => runs()?.find((run) => run.id === picked()) ?? runs()?.[0] ?? null)
  const running = () => runs()?.some((run) => run.state === 'running') ?? false
  const progress = (run: StackMeasureRun) => {
    const live = run.branches.filter((branch) => !branch.error || branch.samples.length)
    return { done: live.reduce((sum, branch) => sum + branch.samples.length, 0), total: live.length * run.samples }
  }

  const act = async (path: string) => {
    setAsking(true)
    setError(null)
    try {
      const run = await props.api.post<StackMeasureRun | null>(path)
      if (run) {
        upsert(run)
        setPicked(run.id)
      }
    } catch (e) {
      fail(e)
    } finally {
      setAsking(false)
    }
  }

  return (
    <div class="measure">
      <Show when={error()}>{(text) => <span class="g-field-error" role="alert">{text()}</span>}</Show>
      <Show when={settings() && runs()} fallback={<Show when={!error()}><Spinner /></Show>}>
        <Show
          when={settings()!.command}
          fallback={
            <EmptyState
              icon="gauge"
              title="No measure command yet"
              body="Gouda runs it on each branch of the stack and charts the median, so the branch that brought a cost in stands out."
              action={<Button onClick={props.onOpenSettings}>Set one up…</Button>}
            />
          }
        >
          <div class="measure-head">
            <code class="measure-command" title={settings()!.command}>{settings()!.command}</code>
            <div class="measure-actions">
              <Show when={(runs()?.length ?? 0) > 1}>
                <select class="g-input measure-runs" aria-label="Run" value={shown()?.id ?? ''} onChange={(e) => setPicked(e.currentTarget.value)}>
                  <For each={runs()!}>{(run) => <option value={run.id}>{when(run.startedAt)}{run.state === 'running' ? ' · measuring' : run.state === 'stopped' ? ' · stopped' : ''}</option>}</For>
                </select>
              </Show>
              <Button variant="quiet" icon="settings" onClick={props.onOpenSettings}>Settings</Button>
              <Show
                when={running()}
                fallback={<Button variant="filled" icon="play" disabled={asking()} onClick={() => void act(`/v1/worktrees/${props.worktreeId}/stack/measure`)}>{runs()!.length ? 'Measure again' : 'Measure'}</Button>}
              >
                <Button icon="square" disabled={asking()} onClick={() => void act(`/v1/worktrees/${props.worktreeId}/stack/measure/stop`)}>Stop</Button>
              </Show>
            </div>
          </div>
          <Show when={shown()} fallback={<span class="g-field-hint">Each branch is measured once to warm up, then {settings()!.samples} times, a sample of each branch in turn.</span>}>
            {(run) => (
              <>
                <span class="measure-status">
                  {run().state === 'running'
                    ? `Measuring… ${progress(run()).done} of ${progress(run()).total} samples`
                    : `${when(run().startedAt)}: ${run().samples} sample${run().samples === 1 ? '' : 's'} of each branch after a warm-up${run().state === 'stopped' ? ', stopped before it finished' : ''}`}
                  {run().against ? `, against ${run().against}` : ''}
                </span>
                <MeasureChart run={run()} />
              </>
            )}
          </Show>
        </Show>
      </Show>
    </div>
  )
}
