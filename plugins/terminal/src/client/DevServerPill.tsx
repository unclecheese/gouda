import { Show } from 'solid-js'
import { Pill, PillAction, PillSegment, StatusDot } from '@gouda/ui/kit.tsx'
import type { TerminalApi } from './api.ts'
import { DEV_SERVER_LABELS, DEV_SERVER_TONES, devServerStatus } from './dev-server-status.ts'
import './terminal.css'

/** The dev server's state in the worktree header, opening the Dev server tool, with Start or Restart beside it. */
export function DevServerPill(props: { api: TerminalApi; worktreeId: string; onShow(): void; onError(error: unknown): void }) {
  const server = devServerStatus(props.api, () => props.worktreeId, (error) => props.onError(error))
  const label = () => DEV_SERVER_LABELS[server.state()].toLowerCase()
  return (
    <Pill title={server.status()?.url ?? 'Dev server'}>
      <PillSegment>
        <button type="button" class="dev-server-pill" aria-label={`Dev server: ${label()}`} onClick={() => props.onShow()}>
          <StatusDot tone={DEV_SERVER_TONES[server.state()]} />
          <span class="muted">dev</span>
          <span class="strong">{label()}</span>
        </button>
      </PillSegment>
      <Show when={server.running()} fallback={<PillAction icon="play" title="Start" disabled={!server.status()} onClick={() => void server.act('start')} />}>
        <PillAction icon="refresh" title="Restart" onClick={() => void server.act('restart')} />
      </Show>
    </Pill>
  )
}
