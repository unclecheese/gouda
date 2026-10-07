import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import type { App } from './app.tsx'

export async function newSession(app: App, worktree: Worktree | null = app.worktree()): Promise<void> {
  if (!worktree || worktree.archivedAt != null || worktree.provisioning) return
  try {
    show(app, worktree, await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`))
  } catch (error) {
    app.fail(error)
  }
}

/** Picks up a Claude Code session started outside Gouda. Throws, so the caller can say why it failed. */
export async function resumeSession(app: App, worktree: Worktree, claudeSessionId: string): Promise<void> {
  show(app, worktree, await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`, { resume: claudeSessionId }))
}

function show(app: App, worktree: Worktree, session: Session): void {
  if (!app.data.sessions.some((s) => s.id === session.id)) app.setData('sessions', app.data.sessions.length, session)
  app.setUi('sessionByWorktree', worktree.id, session.id)
  app.setUi({ tool: 'agent', section: null })
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus())
}

export async function closeSession(app: App, sessionId: string): Promise<void> {
  try {
    await app.api.post(`/v1/sessions/${sessionId}/close`)
  } catch (error) {
    app.fail(error)
  }
}
