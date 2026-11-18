import { Match, Show, Switch } from 'solid-js'
import { Alert, Button, EmptyState, StatusDot } from '@gouda/ui/kit.tsx'
import type { TerminalApi } from './api.ts'
import { DEV_SERVER_LABELS, DEV_SERVER_TONES, devServerStatus } from './dev-server-status.ts'
import './terminal.css'

/** A worktree's Dev server tool: its state and URL, and start, stop and restart. Its output is in the Logs tool. */
export function DevServerView(props: { api: TerminalApi; worktreeId: string; onOpen(url: string): void; onError(error: unknown): void }) {
  const { status, state, running, act } = devServerStatus(props.api, () => props.worktreeId, (error) => props.onError(error))

  const open = (url: string) => {
    void act('adopt')
    props.onOpen(url)
  }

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
      </div>
      <Show when={status()?.error}>
        {(title) => (
          <div class="dev-server-alert">
            <Alert tone="danger" title={title()}>
              <Show when={status()?.tail}>{(tail) => <pre class="dev-server-tail">{tail()}</pre>}</Show>
            </Alert>
          </div>
        )}
      </Show>
      <Show when={status()}>
        <Switch>
          <Match when={state() === 'stopped'}>
            <EmptyState icon="server" title="Dev server stopped" body="Start it on this worktree's own port." />
          </Match>
          <Match when={running()}>
            <EmptyState icon="logs" title={state() === 'ready' ? 'Dev server running' : 'Dev server starting'} body="Its output is in the Logs tool." />
          </Match>
        </Switch>
      </Show>
    </div>
  )
}
