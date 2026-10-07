import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, Show, Switch } from 'solid-js'
import { Alert, Button, Chip, ConfirmButton, Facts, IconButton, Meter, StatusDot, Tabs, type Fact } from '@gouda/ui/kit.tsx'
import { execCommand, type DockerChanged, type DockerContainerAction, type DockerContainerDetail, type DockerPort, type DockerStatsSample } from '../contract.ts'
import { errorText, type DockerApi } from './api.ts'
import { ExecTerminal } from './ExecTerminal.tsx'
import { logBuffer, type LogBuffer } from './logs.ts'
import { containerTone } from './model.ts'
import { dockerSocket } from './socket.ts'
import { detailState, rememberDetail, type DetailTab } from './view-state.ts'

const MAX_MATCHES = 5000

const portLabel = (p: DockerPort): string => (p.hostPort ? `${p.hostPort} → ${p.containerPort}/${p.protocol}` : `${p.containerPort}/${p.protocol}`)

export type ContainerDetailProps = {
  api: DockerApi
  /** A container id or name. */
  target: string
  /** Set when shown in a worktree's Docker tool. */
  worktreeId?: string
  onRemoved?(): void
  onNotify(message: string): void
  /** Opens a Gouda terminal running `command`; only offered inside a worktree. */
  onOpenShell?(command: string, title: string): void
}

/** One container: its controls and the Info, Logs, Stats and Terminal tabs. Shared by the Docker section and the Docker tool. */
export function ContainerDetail(props: ContainerDetailProps) {
  const saved = () => detailState(props.worktreeId, props.target)
  const [detail, setDetail] = createSignal<DockerContainerDetail | null>(null)
  const [missing, setMissing] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  const [showEnv, setShowEnv] = createSignal(false)
  const [tab, setTab] = createSignal<DetailTab>(saved()?.tab ?? 'info')
  const [follow, setFollow] = createSignal(saved()?.follow ?? true)
  const [query, setQuery] = createSignal(saved()?.query ?? '')
  const [match, setMatch] = createSignal(0)
  const path = () => `/v1/docker/containers/${encodeURIComponent(props.target)}`

  const remember = () => rememberDetail(props.worktreeId, props.target, { tab: tab(), follow: follow(), query: query() })

  let generation = 0
  const load = async () => {
    const mine = ++generation
    try {
      const next = await props.api.get<DockerContainerDetail>(`${path()}/inspect`)
      if (mine !== generation) return
      setDetail(next)
      setMissing(false)
    } catch {
      if (mine !== generation) return
      setDetail(null)
      setMissing(true)
    }
  }
  createEffect(on(() => props.target, () => {
    const state = saved()
    setTab(state?.tab ?? 'info')
    setFollow(state?.follow ?? true)
    setQuery(state?.query ?? '')
    setMatch(0)
    setBusy(false)
    setError('')
    setShowEnv(false)
    setDetail(null)
    setMissing(false)
    void load()
  }))
  onCleanup(props.api.on('docker:changed', (payload: DockerChanged) => {
    if (payload.scopes.includes('containers')) void load()
  }))

  const running = () => detail()?.state === 'running'
  const tabs = () => [
    { id: 'info' as const, label: 'Info' },
    { id: 'logs' as const, label: 'Logs' },
    { id: 'stats' as const, label: 'Stats' },
    ...(running() ? [{ id: 'terminal' as const, label: 'Terminal' }] : []),
  ]
  const shown = () => (tab() === 'terminal' && !running() ? 'info' : tab())

  const act = async (work: () => Promise<unknown>, after?: () => void) => {
    setBusy(true)
    setError('')
    try {
      await work()
      after?.()
      await load()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const action = (name: DockerContainerAction) => act(() => props.api.post(`${path()}/action`, { action: name }))
  const remove = () => act(() => props.api.post(`${path()}/remove`, { force: running() }), () => props.onRemoved?.())

  const copyPort = (port: DockerPort) => {
    if (!port.hostPort) return
    const url = `http://localhost:${port.hostPort}`
    void navigator.clipboard?.writeText(url)
    props.onNotify(`Copied ${url}`)
  }

  const shell = (name: string) => {
    if (props.worktreeId && props.onOpenShell) return props.onOpenShell(execCommand(name), `docker: ${name}`)
    void navigator.clipboard?.writeText(execCommand(name))
    props.onNotify('Copied the shell command')
  }

  const [stats, setStats] = createSignal<DockerStatsSample | null>(null)
  const [statsEnded, setStatsEnded] = createSignal(false)
  createEffect(on(() => (tab() === 'stats' ? props.target : null), (target) => {
    setStats(null)
    setStatsEnded(false)
    if (!target) return
    onCleanup(dockerSocket(props.api).attach('stats', target, (event) => {
      if (event.kind === 'stats') setStats(event.sample)
      else if (event.kind === 'end') setStatsEnded(true)
    }))
  }))

  const [log, setLog] = createSignal<LogBuffer | null>(null)
  createEffect(on(() => (tab() === 'logs' ? props.target : null), (target) => setLog(target ? logBuffer(props.api, target) : null)))
  const lines = createMemo(() => (log()?.text() ?? '').split('\n'))
  const matches = createMemo(() => {
    const q = query().toLowerCase()
    if (!q) return []
    const out: number[] = []
    lines().forEach((line, index) => {
      if (out.length < MAX_MATCHES && line.toLowerCase().includes(q)) out.push(index)
    })
    return out
  })
  const current = () => (matches().length ? Math.min(match(), matches().length - 1) : -1)
  const step = (dir: 1 | -1) => {
    const n = matches().length
    if (!n) return
    setFollow(false)
    setMatch((((current() + dir) % n) + n) % n)
    remember()
  }

  const facts = (d: DockerContainerDetail): Fact[] => [
    { label: 'ID', value: d.id, mono: true },
    { label: 'Command', value: d.command, mono: true },
    { label: 'State', value: `${d.state}${d.exitCode !== null && d.state === 'exited' ? ` (exit ${d.exitCode})` : ''}` },
    ...(d.startedAt ? [{ label: 'Started', value: new Date(d.startedAt).toLocaleString() }] : []),
    ...(d.restartCount > 0 ? [{ label: 'Restarts', value: String(d.restartCount) }] : []),
    ...(d.composeProject ? [{ label: 'Compose', value: `${d.composeProject}${d.composeService ? ` / ${d.composeService}` : ''}`, mono: true }] : []),
    ...(d.composeWorkingDir ? [{ label: 'Working dir', value: d.composeWorkingDir, mono: true }] : []),
    ...(d.ports.length
      ? [{
        label: 'Ports',
        value: (
          <span class="docker-chips">
            <For each={d.ports}>
              {(p) => (
                <Chip title={p.hostPort ? `Copy http://localhost:${p.hostPort}` : 'Not published'} disabled={!p.hostPort} onClick={() => copyPort(p)}>
                  {portLabel(p)}
                </Chip>
              )}
            </For>
          </span>
        ),
      }]
      : []),
    ...(d.mounts.length
      ? [{ label: 'Mounts', value: <For each={d.mounts}>{(m) => <div>{m.type}: {m.destination}{m.rw ? '' : ' (ro)'}</div>}</For>, mono: true }]
      : []),
    ...(d.networks.length ? [{ label: 'Networks', value: d.networks.join(', '), mono: true }] : []),
    ...(d.env.length
      ? [{
        label: 'Env',
        value: (
          <Show when={showEnv()} fallback={<Button onClick={() => setShowEnv(true)}>Show {d.env.length} variables</Button>}>
            <For each={d.env}>{(line) => <div class="docker-mono">{line}</div>}</For>
          </Show>
        ),
      }]
      : []),
  ]

  return (
    <div class="docker-container">
      <Show
        when={detail()}
        fallback={<p class="docker-empty">{missing() ? 'Container not found.' : 'Loading…'}</p>}
      >
        {(d) => (
          <>
            <div class="docker-container-head">
              <div class="docker-toolbar">
                <StatusDot tone={containerTone(d().state)} />
                <span class="docker-container-name">{d().name}</span>
                <span class="spacer" />
                <Show when={running()} fallback={<Button disabled={busy()} onClick={() => void action('start')}>Start</Button>}>
                  <Button disabled={busy()} onClick={() => void action('stop')}>Stop</Button>
                  <Button disabled={busy()} onClick={() => void action('restart')}>Restart</Button>
                  <Show when={props.worktreeId && props.onOpenShell} fallback={<Button title="Copy shell command" onClick={() => shell(d().name)}>Copy exec</Button>}>
                    <Button icon="terminal" title="Open shell" onClick={() => shell(d().name)}>Terminal</Button>
                  </Show>
                </Show>
                <ConfirmButton icon="trash" confirmLabel="Remove container?" disabled={busy()} onConfirm={() => void remove()}>Remove</ConfirmButton>
              </div>
              <div class="docker-subline">{d().image} · {d().status}{d().health ? ` · ${d().health}` : ''}</div>
              <Show when={error()}>{(text) => <div class="docker-alert"><Alert>{text()}</Alert></div>}</Show>
            </div>
            <Tabs tabs={tabs()} active={shown()} onChange={(id) => { setTab(id); remember() }} label="Container detail" />
            <Switch>
              <Match when={shown() === 'info'}>
                <div class="docker-info"><Facts grouping="rows" items={facts(d())} /></div>
              </Match>
              <Match when={shown() === 'logs'}>
                <div class="docker-findbar">
                  <input
                    class="g-input"
                    placeholder="Find in logs"
                    aria-label="Find in logs"
                    value={query()}
                    onInput={(e) => {
                      setQuery(e.currentTarget.value)
                      setMatch(0)
                      remember()
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        step(e.shiftKey ? -1 : 1)
                      } else if (e.key === 'Escape' && query()) {
                        e.stopPropagation()
                        setQuery('')
                        remember()
                      }
                    }}
                  />
                  <Show when={query()}><span class="docker-match-count">{current() + 1}/{matches().length}</span></Show>
                  <IconButton icon="chevron-up" title="Previous match" size={13} disabled={!matches().length} onClick={() => step(-1)} />
                  <IconButton icon="chevron-down" title="Next match" size={13} disabled={!matches().length} onClick={() => step(1)} />
                  <span class="spacer" />
                  <span class="docker-log-status" data-ended={log()?.ended() ? '' : undefined}>{log()?.ended() ? 'Log stream ended' : 'Live'}</span>
                  <label class="g-check">
                    <input type="checkbox" checked={follow()} onChange={(e) => { setFollow(e.currentTarget.checked); remember() }} />
                    Follow
                  </label>
                  <Button variant="quiet" title="Clear the log. New lines keep coming in." onClick={() => log()?.clear()}>Clear</Button>
                </div>
                <LogView lines={lines()} follow={follow()} matches={matches()} current={current()} label={`${d().name} logs`} />
              </Match>
              <Match when={shown() === 'stats'}>
                <Show
                  when={stats()}
                  fallback={<p class="docker-empty">{statsEnded() ? 'Stats stopped. The container may have stopped.' : running() ? 'Reading stats…' : "The container isn't running."}</p>}
                >
                  {(s) => (
                    <div class="docker-info">
                      <Facts
                        grouping="rows"
                        items={[
                          { label: 'CPU', value: <span class="docker-meter"><Meter label="CPU" value={s().cpuPercent / 100} />{s().cpuPercent.toFixed(1)}%</span> },
                          { label: 'Memory', value: <span class="docker-meter"><Meter label="Memory" value={s().memPercent / 100} />{s().memUsage} ({s().memPercent.toFixed(1)}%)</span> },
                          { label: 'Network I/O', value: s().netIO, mono: true },
                          { label: 'Block I/O', value: s().blockIO, mono: true },
                          { label: 'PIDs', value: String(s().pids) },
                        ]}
                      />
                    </div>
                  )}
                </Show>
              </Match>
              <Match when={shown() === 'terminal'}>
                <Show when={d().id} keyed>{(id) => <ExecTerminal api={props.api} container={id} />}</Show>
              </Match>
            </Switch>
          </>
        )}
      </Show>
    </div>
  )
}

function LogView(props: { lines: string[]; follow: boolean; matches: number[]; current: number; label: string }) {
  let scroller!: HTMLDivElement
  const hits = createMemo(() => new Set(props.matches))
  createEffect(on(() => [props.lines, props.follow] as const, () => {
    if (props.follow) queueMicrotask(() => (scroller.scrollTop = scroller.scrollHeight))
  }))
  createEffect(on(() => props.current, (index) => {
    if (index < 0) return
    queueMicrotask(() => scroller.querySelector<HTMLElement>(`[data-line="${props.matches[index]}"]`)?.scrollIntoView?.({ block: 'center' }))
  }))
  return (
    <div class="docker-log" ref={scroller} role="log" aria-label={props.label}>
      <For each={props.lines}>
        {(line, index) => (
          <div
            class="docker-log-line"
            data-line={index()}
            data-match={hits().has(index()) ? '' : undefined}
            data-current={props.matches[props.current] === index() ? '' : undefined}
          >
            {line || ' '}
          </div>
        )}
      </For>
    </div>
  )
}
