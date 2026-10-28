import { For, Show } from 'solid-js'
import { ago, isLiveRun, runElapsed, statusLabel, statusTone } from '@gouda/plugin-workflows/client/run-display.ts'
import type { WorkflowRun } from '@gouda/plugin-workflows/contract.ts'
import { useApp } from '../../state/app.tsx'
import { openOn, type HomeModel } from '../../state/home.ts'
import { clockTime } from '../../views/time.ts'

const FINISHED = 3
const UPCOMING = 3

/** "today 22:00", or "Mon 09:00" further off. */
function when(at: number, now: number): string {
  const day = new Date(at).toDateString() === new Date(now).toDateString() ? 'today' : new Date(at).toLocaleDateString('en-NZ', { weekday: 'short' })
  return `${day} ${clockTime(at)}`
}

/** Workflow runs going now and lately, the schedules that run next, and a switch that pauses every project's triggers. */
export function WorkflowsPanel(props: { model: HomeModel }) {
  const app = useApp()
  const tops = () => props.model.runs().filter((run) => !run.rootRunId)
  const live = () => tops().filter(isLiveRun)
  const finished = () => tops().filter((run) => !isLiveRun(run)).slice(0, FINISHED)
  const worktreeOf = (run: WorkflowRun) => app.data.worktrees.find((w) => w.id === run.worktreeId)
  const projectName = (projectId: string | undefined) => app.data.projects.find((p) => p.id === projectId)?.name ?? 'Removed project'
  const paused = () => props.model.paused() === 'all'
  const open = (run: WorkflowRun) => {
    const worktree = worktreeOf(run)
    if (worktree) openOn(app, worktree, 'workflows')
  }
  const empty = () => !live().length && !finished().length && !props.model.upcoming().length
  return (
    <section class="home-card home-panel" aria-label="Workflows">
      <div class="home-panel-title">
        <span>Workflows</span>
        <button type="button" class="home-action" onClick={() => props.model.togglePause()}>{paused() ? '▶ resume all' : '❚❚ pause all'}</button>
      </div>
      <Show when={!empty()} fallback={<p class="home-panel-empty">{paused() ? 'Every project’s triggers are paused.' : 'No workflow has run or is scheduled.'}</p>}>
        <div class="home-panel-rows">
          <For each={[...live(), ...finished()]}>
            {(run) => (
              <button type="button" class="wf-row" onClick={() => open(run)}>
                <span class="wf-dot">
                  <Show when={run.status === 'running'} fallback={<span data-tone={statusTone(run.status)} />}><span class="home-pulse" /></Show>
                </span>
                <span class="wf-text">
                  <span>{run.name}</span>
                  <span>{projectName(worktreeOf(run)?.projectId)} · {isLiveRun(run) ? `started ${clockTime(run.createdAt)}` : ago(run.updatedAt, props.model.now())}</span>
                </span>
                <span class="wf-status" data-tone={statusTone(run.status)}>
                  {run.status === 'running' ? runElapsed(run, props.model.now()) : statusLabel(run.status).toLowerCase()}
                </span>
              </button>
            )}
          </For>
          <For each={props.model.upcoming().slice(0, UPCOMING)}>
            {(next) => (
              <div class="wf-row">
                <span class="wf-dot"><span /></span>
                <span class="wf-text">
                  <span>{next.workflow}</span>
                  <span>{projectName(next.projectId)} · next run</span>
                </span>
                <span class="wf-status">{when(next.at, props.model.now())}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </section>
  )
}
