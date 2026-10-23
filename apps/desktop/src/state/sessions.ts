import { createEffect, createRoot, onCleanup } from 'solid-js'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import type { PromptFileInput } from '@gouda/plugin-agents/contract/events.ts'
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

/** Starts a session in the worktree with `text` as its first prompt, and shows it there. Throws, so the caller can say why it failed. */
export async function startWithPrompt(app: App, worktree: Worktree, text: string): Promise<void> {
  const session = await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`)
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  keep(app, worktree, session)
  app.setUi({ tool: 'agent', section: null })
  await app.api.post(`/v1/sessions/${session.id}/prompt`, { text })
}

/** Starts a session for the first message written in a worktree with none open, and returns its id. Throws, so the caller can say why it failed. */
export async function startFirstSession(app: App, worktree: Worktree): Promise<string> {
  const session = await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`)
  keep(app, worktree, session)
  return session.id
}

/** Picks up a Claude Code session started outside Gouda. Throws, so the caller can say why it failed. */
export async function resumeSession(app: App, worktree: Worktree, claudeSessionId: string): Promise<void> {
  show(app, worktree, await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`, { resume: claudeSessionId }))
}

/**
 * Starts a session in the same worktree carrying on from this one's conversation, and shows it. Throws, so the caller
 * can say why it failed.
 */
export async function forkSession(app: App, sessionId: string): Promise<void> {
  const session = await app.api.post<Session>(`/v1/sessions/${sessionId}/fork`)
  const worktree = app.data.worktrees.find((w) => w.id === session.worktreeId)
  if (worktree) show(app, worktree, session)
}

/**
 * Starts a session's queued prompt now, in a new session in the same worktree carrying on from its conversation, and
 * shows it. Throws, so the caller can say why it failed.
 */
export async function branchQueued(app: App, sessionId: string, promptId: string): Promise<void> {
  const session = await app.api.post<Session>(`/v1/sessions/${sessionId}/queue/${promptId}/branch`)
  const worktree = app.data.worktrees.find((w) => w.id === session.worktreeId)
  if (worktree) show(app, worktree, session)
}

/**
 * Starts `text`, or nothing yet, in a new session in the same worktree carrying on from the session's conversation,
 * and shows it. Throws, so the caller can say why it failed.
 */
export async function branchPrompt(app: App, sessionId: string, text: string, files: PromptFileInput[]): Promise<void> {
  const session = await app.api.post<Session>(`/v1/sessions/${sessionId}/branch`, files.length ? { text, files } : { text })
  const worktree = app.data.worktrees.find((w) => w.id === session.worktreeId)
  if (worktree) show(app, worktree, session)
}

/** How long Ask Claude to start waits for a worktree to show up at all. */
export const START_TIMEOUT_MS = 60_000

/**
 * Starts a session in the worktree once it has been created, and sends `text` as its first prompt. The
 * session comes to the front only while its worktree is the one on screen. A worktree that fails to set up,
 * goes away or never shows up within `timeoutMs` starts nothing, and the user hears Claude didn't start.
 */
export function startWhenReady(app: App, worktreeId: string, text: string, options: { timeoutMs?: number } = {}): void {
  createRoot((dispose) => {
    let seen = false
    const timer = setTimeout(() => {
      if (seen) return
      dispose()
      app.notify('error', "Claude didn't start: the worktree never showed up.")
    }, options.timeoutMs ?? START_TIMEOUT_MS)
    onCleanup(() => clearTimeout(timer))
    createEffect(() => {
      const worktree = app.data.worktrees.find((w) => w.id === worktreeId) ?? null
      if (worktree) seen = true
      if (!seen || worktree?.provisioning?.status === 'running') return
      dispose()
      if (!canStartSession(worktree)) return app.notify('error', "Claude didn't start: the worktree wasn't created.")
      void (async () => {
        const session = await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`)
        keep(app, worktree, session)
        if (app.worktree()?.id === worktree.id) app.setUi({ tool: 'agent', section: null })
        await app.api.post(`/v1/sessions/${session.id}/prompt`, { text })
      })().catch(app.fail)
    })
  })
}

/** Adds a session the service just made to the list, and makes it the worktree's own. */
function keep(app: App, worktree: Worktree, session: Session): void {
  if (!app.data.sessions.some((s) => s.id === session.id)) app.setData('sessions', app.data.sessions.length, session)
  app.setUi('sessionByWorktree', worktree.id, session.id)
}

function show(app: App, worktree: Worktree, session: Session): void {
  keep(app, worktree, session)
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
