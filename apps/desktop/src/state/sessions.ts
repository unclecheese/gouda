import { createEffect, createRoot } from 'solid-js'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import type { App } from './app.tsx'

export async function newSession(app: App, worktree: Worktree | null = app.worktree()): Promise<void> {
  if (!canStartSession(worktree)) return
  await startSession(app, worktree).catch(app.fail)
}

export const canStartSession = (worktree: Worktree | null): worktree is Worktree =>
  worktree != null && worktree.archivedAt == null && !worktree.provisioning

/** Starts a session in the worktree and shows it. Throws, so the caller can say why it failed. */
export async function startSession(app: App, worktree: Worktree): Promise<void> {
  show(app, worktree, await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`))
}

/** Picks up a Claude Code session started outside Gouda. Throws, so the caller can say why it failed. */
export async function resumeSession(app: App, worktree: Worktree, claudeSessionId: string): Promise<void> {
  show(app, worktree, await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`, { resume: claudeSessionId }))
}

/**
 * Starts a session in the worktree once it has been created, and sends `text` as its first prompt. The
 * session comes to the front only while its worktree is the one on screen.
 */
export function startWhenReady(app: App, worktreeId: string, text: string): void {
  createRoot((dispose) => {
    let seen = false
    createEffect(() => {
      const worktree = app.data.worktrees.find((w) => w.id === worktreeId) ?? null
      if (worktree) seen = true
      if (!seen || worktree?.provisioning?.status === 'running') return
      dispose()
      if (!canStartSession(worktree)) return app.notify('error', "Couldn't start Claude: the worktree wasn't created.")
      void (async () => {
        const session = await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`)
        if (!app.data.sessions.some((s) => s.id === session.id)) app.setData('sessions', app.data.sessions.length, session)
        app.setUi('sessionByWorktree', worktree.id, session.id)
        if (app.worktree()?.id === worktree.id) app.setUi({ tool: 'agent', section: null })
        await app.api.post(`/v1/sessions/${session.id}/prompt`, { text })
      })().catch(app.fail)
    })
  })
}

function show(app: App, worktree: Worktree, session: Session): void {
  if (!app.data.sessions.some((s) => s.id === session.id)) app.setData('sessions', app.data.sessions.length, session)
  app.setUi('sessionByWorktree', worktree.id, session.id)
  app.setUi({ tool: 'agent', section: null })
  focusComposer()
}

/** Adds `text` to the draft of the worktree's active session, and takes the user there to finish the message. */
export function addToMessage(app: App, worktreeId: string, text: string): void {
  const live = app.sessionsFor(worktreeId)
  const session = live.find((s) => s.id === app.ui.sessionByWorktree[worktreeId]) ?? live.at(-1)
  if (!session) return app.notify('error', 'No session is running in this worktree.')
  app.drafts.insert(session.id, text)
  app.setUi('sessionByWorktree', worktreeId, session.id)
  app.setUi({ tool: 'agent', section: null })
  focusComposer()
}

function focusComposer(): void {
  requestAnimationFrame(() => {
    const textarea = document.querySelector<HTMLTextAreaElement>('.composer textarea')
    textarea?.focus()
    textarea?.setSelectionRange(textarea.value.length, textarea.value.length)
  })
}

export async function closeSession(app: App, sessionId: string): Promise<void> {
  await endSession(app, sessionId).catch(app.fail)
}

/** Closes the session. Throws, so the caller can say why it failed. */
export async function endSession(app: App, sessionId: string): Promise<void> {
  await app.api.post(`/v1/sessions/${sessionId}/close`)
}
