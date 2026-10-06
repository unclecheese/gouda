import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import type { App } from './app.tsx'

export async function newSession(app: App, worktree: Worktree | null = app.worktree()): Promise<void> {
  if (!worktree || worktree.archivedAt != null || worktree.provisioning) return
  try {
    const session = await app.api.post<Session>(`/v1/worktrees/${worktree.id}/sessions`)
    if (!app.data.sessions.some((s) => s.id === session.id)) app.setData('sessions', app.data.sessions.length, session)
    app.setUi('sessionByWorktree', worktree.id, session.id)
    app.setUi({ tool: 'agent', section: null })
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus())
  } catch (error) {
    app.fail(error)
  }
}

export async function closeSession(app: App, sessionId: string): Promise<void> {
  try {
    await app.api.post(`/v1/sessions/${sessionId}/close`)
  } catch (error) {
    app.fail(error)
  }
}
