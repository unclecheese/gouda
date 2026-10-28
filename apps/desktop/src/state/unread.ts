import { createEffect, createSignal, onCleanup } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { shownTool } from '../shell/ToolsRail.tsx'
import { useApp, type App } from './app.tsx'

/** Whether the session's transcript is on screen: the Agent tool shows it, with no section or Home over it. */
const onScreen = (app: App, sessionId: string): boolean =>
  !app.ui.home && app.ui.section == null && shownTool(app).id === 'agent' && app.session()?.id === sessionId

/** Whether a turn of the session has ended since you last looked at it. The one on screen never is. */
export const unreadSession = (app: App, session: Session): boolean =>
  session.unread === true && session.closedAt == null && !onScreen(app, session.id)

export const unreadWorktree = (app: App, worktreeId: string): boolean => app.sessionsFor(worktreeId).some((s) => unreadSession(app, s))

export const unreadProject = (app: App, projectId: string): boolean =>
  app.data.worktrees.some((w) => w.projectId === projectId && w.archivedAt == null && unreadWorktree(app, w.id))

/** Marks the session on screen seen while the window has focus, so what it said is read once you're looking. */
export function UnreadSync() {
  const app = useApp()
  const [focused, setFocused] = createSignal(document.hasFocus())
  const focus = () => setFocused(true)
  const blur = () => setFocused(false)
  window.addEventListener('focus', focus)
  window.addEventListener('blur', blur)
  onCleanup(() => {
    window.removeEventListener('focus', focus)
    window.removeEventListener('blur', blur)
  })
  createEffect(() => {
    const session = app.session()
    if (session?.unread && focused() && onScreen(app, session.id)) void app.api.post(`/v1/sessions/${session.id}/seen`).catch(() => {})
  })
  return null
}
