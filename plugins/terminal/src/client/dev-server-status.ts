import { createEffect, createSignal, on, onCleanup, type Accessor } from 'solid-js'
import type { Tone } from '@gouda/ui/kit.tsx'
import type { DevServerState, DevServerStatus } from '../contract.ts'
import type { TerminalApi } from './api.ts'

export const DEV_SERVER_LABELS: Record<DevServerState, string> = { stopped: 'Stopped', starting: 'Starting…', ready: 'Running', failed: 'Failed', crashed: 'Crashed' }
export const DEV_SERVER_TONES: Record<DevServerState, Tone> = { stopped: 'muted', starting: 'warn', ready: 'ok', failed: 'danger', crashed: 'danger' }

/** The worktree's dev server as the service last said, null until it has, and the actions on it. */
export function devServerStatus(api: TerminalApi, worktreeId: Accessor<string>, onError: (error: unknown) => void) {
  const [status, setStatus] = createSignal<DevServerStatus | null>(null)
  const path = () => `/v1/worktrees/${worktreeId()}/dev-server`

  createEffect(on(worktreeId, (id) => {
    setStatus(null)
    api.get<DevServerStatus>(path()).then((next) => id === worktreeId() && setStatus(next), onError)
  }))
  onCleanup(api.on('dev-server:changed', (next: DevServerStatus) => {
    if (next.worktreeId === worktreeId()) setStatus(next)
  }))

  const act = async (action: 'start' | 'stop' | 'restart' | 'adopt') => {
    try {
      const next = await api.post<DevServerStatus>(`${path()}/${action}`)
      if (next?.worktreeId === worktreeId()) setStatus(next)
    } catch (error) {
      onError(error)
    }
  }
  const state = () => status()?.state ?? 'stopped'
  return { status, state, act, running: () => state() === 'starting' || state() === 'ready' }
}
