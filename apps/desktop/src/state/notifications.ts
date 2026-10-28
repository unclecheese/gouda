import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createEffect, onCleanup } from 'solid-js'
import { startedByPerson, type Session, type SessionState, type Settings } from '@gouda/protocol/domain.ts'
import type { WorkflowNotice } from '@gouda/plugin-workflows/contract.ts'
import { shownTool } from '../shell/ToolsRail.tsx'
import { useApp, type App } from './app.tsx'

export type NoticeKind = 'needs-input' | 'finished' | 'error'

/** A banner for a session: what happened, where, and the session it takes you to. */
export type Notice = { title: string; body: string; tag: string }

/** How long a change waits before it's shown, so one that passes straight away raises nothing. */
export const HOLD_MS = 1000

/** The setting that switches each kind of banner. */
export const NOTICE_SETTINGS: Record<NoticeKind, keyof Settings> = { 'needs-input': 'notifyNeedsInput', finished: 'notifyFinished', error: 'notifyError' }

const SAID: Record<NoticeKind, string> = { 'needs-input': 'needs you', finished: 'finished', error: 'failed' }

/**
 * What a person's session moving on from `before` is worth a banner for: starting to wait on you, failing, or finishing
 * a turn. A session seen for the first time, a workflow step's, which its run reports on, or one closing is no news.
 */
export function noticeKind(before: SessionState | undefined, after: Session): NoticeKind | null {
  if (before == null || before === after.state || after.closedAt != null || !startedByPerson(after)) return null
  if (after.state === 'needs_input') return 'needs-input'
  if (after.state === 'error') return 'error'
  return before === 'running' && after.state === 'idle' ? 'finished' : null
}

/** What the notifier does outside the renderer: macOS banners, the Dock badge, and whether the window has focus. */
export type NotifierHost = {
  show(notice: Notice): void
  setBadge(count: number | null): void
  focused(): boolean
  /** Hears which session a clicked banner was for, until the returned function is called. */
  onActivated(handler: (tag: string) => void): () => void
}

/** Whether you're looking at the session: the window has focus and its transcript is on screen. */
export const looking = (app: App, host: NotifierHost, sessionId: string): boolean =>
  host.focused() && !app.ui.home && app.ui.section == null && shownTool(app).id === 'agent' && app.session()?.id === sessionId

/** What a banner's tag says to go to: a worktree, for a workflow's notice, or a session. */
const WORKTREE_TAG = 'worktree:'

/** Takes Gouda to the worktree, out of any section. */
export function goToWorktree(app: App, worktreeId: string): void {
  const worktree = app.data.worktrees.find((w) => w.id === worktreeId)
  if (!worktree) return
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.setUi({ projectId: worktree.projectId, section: null })
}

/** Takes Gouda to the session: its project, worktree and tab, with its transcript on screen. */
export function goToSession(app: App, sessionId: string): void {
  const session = app.data.sessions.find((s) => s.id === sessionId)
  const worktree = session && app.data.worktrees.find((w) => w.id === session.worktreeId)
  if (!session || !worktree) return
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.setUi('sessionByWorktree', worktree.id, session.id)
  app.setUi('projectId', worktree.projectId)
  app.showTool('agent')
}

/**
 * Shows a banner when a session you aren't looking at needs you, finishes a turn or fails, as the settings allow, and
 * keeps the Dock badge at the number of worktrees waiting on you. Each change waits `HOLD_MS` first and is dropped if
 * the session has moved on; whether you're looking is asked then. A workflow's Notify step shows one whenever Gouda
 * isn't focused, since its toast covers the rest. Clicking a banner takes you to its session, or its worktree.
 */
export function createNotifier(app: App, host: NotifierHost, options: { holdMs?: number } = {}): void {
  const states = new Map<string, SessionState>()
  const held = new Map<string, ReturnType<typeof setTimeout>>()
  createEffect(() => {
    for (const session of app.data.sessions) if (!states.has(session.id)) states.set(session.id, session.state)
  })
  const on = (setting: keyof Settings) => app.settings()?.[setting] !== false

  const release = (sessionId: string, kind: NoticeKind, state: SessionState) => {
    held.delete(sessionId)
    const session = app.data.sessions.find((s) => s.id === sessionId)
    if (!session || states.get(sessionId) !== state || session.closedAt != null) return
    if (!on(NOTICE_SETTINGS[kind]) || looking(app, host, sessionId)) return
    const worktree = app.data.worktrees.find((w) => w.id === session.worktreeId)
    const project = worktree && app.data.projects.find((p) => p.id === worktree.projectId)
    host.show({ title: `${session.title} ${SAID[kind]}`, body: [project?.slug, worktree?.name].filter(Boolean).join(' / '), tag: sessionId })
  }

  const offSession = app.api.on('agents:session', (session: Session) => {
    const kind = noticeKind(states.get(session.id), session)
    states.set(session.id, session.state)
    if (!kind) return
    clearTimeout(held.get(session.id))
    held.set(session.id, setTimeout(() => release(session.id, kind, session.state), options.holdMs ?? HOLD_MS))
  })
  const offNotice = app.api.on('workflows:notice', (notice: WorkflowNotice) => {
    if (notice.kind !== 'notify' || host.focused()) return
    const worktree = app.data.worktrees.find((w) => w.id === notice.worktreeId)
    const project = worktree && app.data.projects.find((p) => p.id === worktree.projectId)
    const where = [project?.slug, worktree?.name].filter(Boolean).join(' / ')
    host.show({ title: notice.title, body: notice.message || where, tag: `${WORKTREE_TAG}${notice.worktreeId}` })
  })
  const offActivated = host.onActivated((tag) => (tag.startsWith(WORKTREE_TAG) ? goToWorktree(app, tag.slice(WORKTREE_TAG.length)) : goToSession(app, tag)))

  createEffect(() => host.setBadge(on('dockBadge') && app.attentionCount() > 0 ? app.attentionCount() : null))

  onCleanup(() => {
    offSession()
    offNotice()
    offActivated()
    for (const timer of held.values()) clearTimeout(timer)
    host.setBadge(null)
  })
}

const tauriHost: NotifierHost = {
  show: (notice) => void invoke('show_notification', notice).catch(() => {}),
  setBadge: (count) => void invoke('set_badge', { count }).catch(() => {}),
  focused: () => document.hasFocus(),
  onActivated: (handler) => {
    let off: (() => void) | undefined
    let disposed = false
    void listen<string>('notification-activated', (event) => handler(event.payload)).then((unlisten) => (disposed ? unlisten() : (off = unlisten)))
    return () => {
      disposed = true
      off?.()
    }
  },
}

/** Sends a test banner, which goes nowhere when clicked. */
export const sendTestNotice = (): Promise<boolean> =>
  invoke<boolean>('show_notification', { title: 'Gouda notifications are on', body: 'This is how a session that needs you looks.', tag: '' })

/** Banners and the Dock badge for the desktop app. */
export function NotificationSync() {
  createNotifier(useApp(), tauriHost)
  return null
}
