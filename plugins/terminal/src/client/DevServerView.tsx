import { createEffect, createSignal, on, Show } from 'solid-js'
import { Alert, Button, EmptyState, StatusDot } from '@gouda/ui/kit.tsx'
import type { TerminalApi } from './api.ts'
import { DEV_SERVER_LABELS, DEV_SERVER_TONES, devServerStatus } from './dev-server-status.ts'
import { XtermPane } from './XtermPane.tsx'
import './terminal.css'

/** A worktree's Dev server tool: its state and URL, start, stop and restart, and its output in a terminal. */
export function DevServerView(props: { api: TerminalApi; worktreeId: string; onOpen(url: string): void; onError(error: unknown): void }) {
  const { status, state, running, act } = devServerStatus(props.api, () => props.worktreeId, (error) => props.onError(error))
  const [showLogs, setShowLogs] = createSignal(false)
  createEffect(on(() => props.worktreeId, () => setShowLogs(false)))

  const open = (url: string) => {
    void act('adopt')
    props.onOpen(url)
  }
  const toggleLogs = () => {
    if (!showLogs()) void act('adopt')
    setShowLogs(!showLogs())
  }

  const reason = () => status()?.error?.split('\n\n') ?? []

  return (
    <div class="dev-server">
      <div class="dev-server-head">
        <StatusDot tone={DEV_SERVER_TONES[state()]} title={DEV_SERVER_LABELS[state()]} />
        <span class="dev-server-state">{DEV_SERVER_LABELS[state()]}</span>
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
