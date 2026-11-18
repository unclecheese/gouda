import { createEffect, on, Show } from 'solid-js'
import { EmptyState } from '@gouda/ui/kit.tsx'
import { LogHead } from '@gouda/ui/log.tsx'
import type { TerminalApi } from './api.ts'
import { DEV_SERVER_LABELS, DEV_SERVER_TONES, devServerStatus } from './dev-server-status.ts'
import { XtermPane } from './XtermPane.tsx'
import './terminal.css'

/** The worktree's dev server as a log: its own terminal while it has one, which adopts the server as nothing else stops it then. */
export function DevServerLog(props: { api: TerminalApi; worktreeId: string; onError(error: unknown): void }) {
  const { status, state, act } = devServerStatus(props.api, () => props.worktreeId, (error) => props.onError(error))
  createEffect(on(() => status()?.terminalId, (terminalId) => terminalId && void act('adopt')))
  return (
    <>
      <LogHead tone={DEV_SERVER_TONES[state()]} title="Dev server" meta={[DEV_SERVER_LABELS[state()], status()?.url].filter(Boolean).join(' · ')} />
      <Show
        when={status()?.terminalId}
        keyed
        fallback={<EmptyState icon="server" title="Dev server stopped" body="Start it from the Dev server tool, and its output shows here." />}
      >
        {(terminalId) => <XtermPane url={props.api.socketUrl(`/v1/terminals/${terminalId}/stream`)} />}
      </Show>
    </>
  )
}
