import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js'
import { actionLogs, actionLogStatus, actionLogTitle, actionLogTone, ActionLogView } from '@gouda/plugin-badges/client/ActionLog.tsx'
import { DEV_SERVER_LABELS, DEV_SERVER_TONES, devServerStatus } from '@gouda/plugin-terminal/client/dev-server-status.ts'
import { DevServerLog } from '@gouda/plugin-terminal/client/DevServerLog.tsx'
import type { WorkflowRun, WorkflowRunChanged } from '@gouda/plugin-workflows/contract.ts'
import { ago, isLiveRun, statusLabel, statusTone } from '@gouda/plugin-workflows/client/run-display.ts'
import { RunLog } from '@gouda/plugin-workflows/client/RunLog.tsx'
import { EmptyState, PanelResize, StatusDot, type Tone } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { openWorkflowRun } from './Workflows.tsx'

const DEV_SERVER = 'dev-server'

/** A log in the list: a workflow run or a command action, by `run:<id>` or `action:<id>`. */
type Entry = { key: string; title: string; tone: Tone; status: string; at: number; live: boolean }

function Row(props: { tone: Tone; status: string; title: string; meta: string; selected: boolean; onSelect(): void }) {
  return (
    <li>
      <button type="button" class="logs-row" aria-current={props.selected ? 'true' : undefined} data-selected={props.selected ? '' : undefined} onClick={() => props.onSelect()}>
        <StatusDot tone={props.tone} title={props.status} />
        <span class="logs-row-name">{props.title}</span>
        <span class="logs-row-meta">{props.meta}</span>
      </button>
    </li>
  )
}

function DevServerRow(props: { worktreeId: string; selected: boolean; onSelect(): void }) {
  const app = useApp()
  const server = devServerStatus(app.api, () => props.worktreeId, app.fail)
  return <Row tone={DEV_SERVER_TONES[server.state()]} status={DEV_SERVER_LABELS[server.state()]} title="Dev server" meta={DEV_SERVER_LABELS[server.state()]} selected={props.selected} onSelect={props.onSelect} />
}

function WorktreeLogs(props: { worktreeId: string; projectId: string }) {
  const app = useApp()
  const id = props.worktreeId
  const hasDevServer = () => app.devServer(props.projectId)
  const [now, setNow] = createSignal(Date.now())
  const tick = setInterval(() => setNow(Date.now()), 30_000)
  onCleanup(() => clearInterval(tick))

  const [runs, setRuns] = createSignal<WorkflowRun[] | null>(null)
  let generation = 0
  const loadRuns = async () => {
    const mine = ++generation
    try {
      const list = await app.api.get<WorkflowRun[]>(`/v1/worktrees/${encodeURIComponent(id)}/workflow-runs`)
      if (mine === generation) setRuns(list)
    } catch (error) {
      if (mine === generation) setRuns((had) => had ?? [])
      app.fail(error)
    }
  }
  void loadRuns()
  onCleanup(app.api.on('workflows:run-changed', (payload: WorkflowRunChanged) => payload.worktreeId === id && void loadRuns()))
  const actions = actionLogs(app.api, id, app.fail)

  const entries = createMemo((): Entry[] => [
    ...(runs() ?? []).map((run) => ({ key: `run:${run.id}`, title: run.name, tone: statusTone(run.status), status: statusLabel(run.status), at: run.createdAt, live: isLiveRun(run) })),
    ...(actions() ?? []).map((log) => ({ key: `action:${log.id}`, title: actionLogTitle(log), tone: actionLogTone(log), status: actionLogStatus(log), at: log.startedAt, live: log.status === 'running' })),
  ].sort((a, b) => b.at - a.at))

  // Opens on what's running, then the dev server, then the newest log, and stays on what it's on while that's there.
  const [chosen, setChosen] = createSignal<string | null>(null)
  createEffect(() => {
    if (runs() == null || actions() == null) return
    const current = chosen()
    if (current === DEV_SERVER ? hasDevServer() : entries().some((entry) => entry.key === current)) return
    setChosen(entries().find((entry) => entry.live)?.key ?? (hasDevServer() ? DEV_SERVER : (entries()[0]?.key ?? null)))
  })
  const chosenId = (kind: 'run' | 'action') => {
    const key = chosen()
    return key?.startsWith(`${kind}:`) ? key.slice(kind.length + 1) : null
  }

  return (
    <div class="logs">
      <ul class="logs-list" aria-label="Logs">
        <Show when={hasDevServer()}>
          <DevServerRow worktreeId={id} selected={chosen() === DEV_SERVER} onSelect={() => setChosen(DEV_SERVER)} />
        </Show>
        <For each={entries()}>
          {(entry) => <Row tone={entry.tone} status={entry.status} title={entry.title} meta={ago(entry.at, now())} selected={chosen() === entry.key} onSelect={() => setChosen(entry.key)} />}
        </For>
      </ul>
      <PanelResize id="logs-list" label="Resize the log list" min={200} />
      <div class="logs-view">
        <Switch fallback={<EmptyState icon="logs" title="No logs yet" body="Workflow runs, badge actions and the dev server put their output here." />}>
          <Match when={chosen() === DEV_SERVER}>
            <DevServerLog api={app.api} worktreeId={id} onError={app.fail} />
          </Match>
          <Match when={chosenId('run')} keyed>
            {(runId) => <RunLog api={app.api} runId={runId} onOpenRun={() => openWorkflowRun(app, id, runId)} onError={app.fail} />}
          </Match>
          <Match when={chosenId('action')} keyed>
            {(logId) => <Show when={actions()?.find((log) => log.id === logId)}>{(log) => <ActionLogView log={log()} />}</Show>}
          </Match>
        </Switch>
      </div>
    </div>
  )
}

/**
 * The Logs tool: what the worktree's dev server, workflow runs and badge command actions put out, picked from a list,
 * the dev server first and then the rest newest first.
 */
export function Logs() {
  const app = useApp()
  return <Show when={app.worktree()?.id} keyed>{(worktreeId) => <WorktreeLogs worktreeId={worktreeId} projectId={app.worktree()!.projectId} />}</Show>
}
