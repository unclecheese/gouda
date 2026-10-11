import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import type { PauseAllWorkflowTriggers, WorkflowsSummary } from '@gouda/plugin-workflows/contract.ts'
import { startedByPerson } from '@gouda/protocol/domain.ts'
import { useApp } from './app.tsx'

const PUSH_MS = 1000

/** What the menu-bar menu shows, which Rust builds the menu from. */
export type TrayStatus = { status: string; next: string | null; paused: WorkflowsSummary['paused'] }

/** The menu's status line, from the worktrees Claude is working in and how many runs are live. */
export function statusLine(claudeIn: string[], runs: number): string {
  const worktrees = new Set(claudeIn)
  const parts = [
    worktrees.size === 1 && `Claude is working in ${[...worktrees][0]}`,
    worktrees.size > 1 && `Claude is working in ${worktrees.size} worktrees`,
    runs > 0 && `${runs} run${runs === 1 ? '' : 's'} working`,
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'Nothing running'
}

/** The menu's line for the schedule that runs next, in local time, with its weekday when it isn't today. */
export function nextLine(next: WorkflowsSummary['next'], now = Date.now()): string | null {
  if (!next) return null
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(next.at)
  if (new Date(next.at).toDateString() === new Date(now).toDateString()) return `Next: ${next.workflow} at ${time}`
  return `Next: ${next.workflow} on ${new Intl.DateTimeFormat('en-GB', { weekday: 'short' }).format(next.at)} at ${time}`
}

/** Runs `fn` once the calls in this tick are made, then at most once every `ms`, the last call landing once the wait is up. */
export function throttle(fn: () => void, ms: number): { (): void; cancel(): void } {
  let last = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = () => {
    timer = undefined
    last = Date.now()
    fn()
  }
  const throttled = () => {
    if (timer) return
    timer = setTimeout(run, Math.max(0, last + ms - Date.now()))
  }
  throttled.cancel = () => {
    clearTimeout(timer)
    timer = undefined
  }
  return throttled
}

/**
 * Keeps the menu-bar menu up to date: pushes what's working, the next schedule and the pause state into Rust
 * whenever they change, about once a second at most, and pauses every project when the menu's switch asks.
 */
export function TrayStatus() {
  const app = useApp()
  const [summary, setSummary] = createSignal<WorkflowsSummary | null>(null)
  // The answer to the request made last wins, so one that was slow to come back can't undo a newer one.
  let generation = 0
  const settle = (request: Promise<WorkflowsSummary>, failed: (error: unknown) => void) => {
    const mine = ++generation
    request.then((next) => mine === generation && setSummary(next), failed)
  }
  const loadSummary = throttle(() => settle(app.api.get<WorkflowsSummary>('/v1/workflows/summary'), () => {}), PUSH_MS)
  loadSummary()

  const status = createMemo<TrayStatus>(() => {
    const names = new Map(app.data.worktrees.map((worktree) => [worktree.id, worktree.name]))
    const claudeIn = app.data.sessions
      .filter((session) => session.closedAt == null && session.state === 'running' && startedByPerson(session))
      .map((session) => names.get(session.worktreeId) ?? 'a worktree')
    const current = summary()
    return { status: statusLine(claudeIn, current?.runs.length ?? 0), next: nextLine(current?.next ?? null), paused: current?.paused ?? 'none' }
  })
  const push = throttle(() => void invoke('set_tray_status', { status: status() }).catch(() => {}), PUSH_MS)
  createEffect(() => {
    status()
    push()
  })

  const unsubscribers = [
    app.api.on('workflows:run-changed', loadSummary),
    app.api.on('workflows:triggers-changed', loadSummary),
    app.api.on('projects:changed', loadSummary),
  ]
  let disposed = false
  let unlisten: (() => void) | undefined
  void listen<boolean>('tray-pause', (event) => {
    const body: PauseAllWorkflowTriggers = { paused: event.payload }
    settle(app.api.post<WorkflowsSummary>('/v1/workflow-triggers/pause', body), app.fail)
  }).then((off) => (disposed ? off() : (unlisten = off)))
  onCleanup(() => {
    disposed = true
    unlisten?.()
    unsubscribers.forEach((off) => off())
    loadSummary.cancel()
    push.cancel()
  })
  return null
}
