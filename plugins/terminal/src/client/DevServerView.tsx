import { createEffect, createSignal, on, onCleanup, Show } from 'solid-js'
import { Alert, Button, EmptyState, StatusDot, type Tone } from '@gouda/ui/kit.tsx'
import type { DevServerState, DevServerStatus } from '../contract.ts'
import type { TerminalApi } from './api.ts'
import { XtermPane } from './XtermPane.tsx'
import './terminal.css'

const LABELS: Record<DevServerState, string> = { stopped: 'Stopped', starting: 'Starting…', ready: 'Running', failed: 'Failed', crashed: 'Crashed' }
const TONES: Record<DevServerState, Tone> = { stopped: 'muted', starting: 'warn', ready: 'ok', failed: 'danger', crashed: 'danger' }

/** A worktree's Dev server tool: its state and URL, start, stop and restart, and its output in a terminal. */
export function DevServerView(props: { api: TerminalApi; worktreeId: string; onOpen(url: string): void; onError(error: unknown): void }) {
  const [status, setStatus] = createSignal<DevServerStatus | null>(null)
  const [showLogs, setShowLogs] = createSignal(false)
  const path = () => `/v1/worktrees/${props.worktreeId}/dev-server`

  createEffect(on(() => props.worktreeId, (worktreeId) => {
    setStatus(null)
    setShowLogs(false)
    props.api.get<DevServerStatus>(path()).then((next) => worktreeId === props.worktreeId && setStatus(next), props.onError)
  }))
  onCleanup(props.api.on('dev-server:changed', (next: DevServerStatus) => {
    if (next.worktreeId === props.worktreeId) setStatus(next)
  }))

  const act = async (action: 'start' | 'stop' | 'restart' | 'adopt') => {
    try {
      const next = await props.api.post<DevServerStatus>(`${path()}/${action}`)
      if (next?.worktreeId === props.worktreeId) setStatus(next)
    } catch (error) {
      props.onError(error)
    }
  }
  const open = (url: string) => {
    void act('adopt')
    props.onOpen(url)
  }
  const toggleLogs = () => {
    if (!showLogs()) void act('adopt')
    setShowLogs(!showLogs())
  }

  const state = () => status()?.state ?? 'stopped'
  const running = () => state() === 'starting' || state() === 'ready'
  const reason = () => status()?.error?.split('\n\n') ?? []

  return (
    <div class="dev-server">
      <div class="dev-server-head">
        <StatusDot tone={TONES[state()]} title={LABELS[state()]} />
        <span class="dev-server-state">{LABELS[state()]}</span>
        <Show when={status()?.url}>
          {(url) => (
            <a class="dev-server-url" href={url()} onClick={(e) => { e.preventDefault(); open(url()) }}>{url()}</a>
          )}
        </Show>
        <span class="spacer" />
        <Button icon="external-link" disabled={state() !== 'ready'} onClick={() => open(status()!.url!)}>open in browser</Button>
        <Show when={running()} fallback={<Button variant="filled" icon="play" disabled={!status()} onClick={() => void act('start')}>start</Button>}>
          <Button icon="refresh" onClick={() => void act('restart')}>restart</Button>
          <Button icon="square" onClick={() => void act('stop')}>stop</Button>
        </Show>
        <Button variant="quiet" aria-pressed={showLogs()} disabled={!status()?.terminalId} onClick={toggleLogs}>logs</Button>
      </div>
      <Show when={reason()[0]}>
        {(title) => (
          <div class="dev-server-alert">
            <Alert tone="danger" title={title()}>
              <Show when={reason().length > 1}><pre class="dev-server-tail">{reason().slice(1).join('\n\n')}</pre></Show>
            </Alert>
          </div>
        )}
      </Show>
      <Show
        when={showLogs() && status()?.terminalId}
        keyed
        fallback={
          <Show when={state() === 'stopped' && status()}>
            <EmptyState icon="server" title="Dev server stopped" body="Start it on this worktree's own port." />
          </Show>
        }
      >
        {(terminalId) => <XtermPane url={props.api.socketUrl(`/v1/terminals/${terminalId}/stream`)} />}
      </Show>
    </div>
  )
}
