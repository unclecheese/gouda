import { createSignal } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import type { ContextSent } from '../contract/context.ts'
import type { AgentsApi } from './api.ts'

/** What was last sent to each session, as each section's compact text, for as long as the app runs. */
const sent = new Map<string, { at: number; sections: Record<string, string> }>()
const targets = new Map<string, string>()
const [version, setVersion] = createSignal(0)
const bump = () => setVersion((n) => n + 1)

export type SyncStatus = { kind: 'never' } | { kind: 'synced'; at: number } | { kind: 'stale'; at: number; changes: number }

export function recordSent(sessionId: string, sections: Record<string, string>, at = Date.now()): void {
  sent.set(sessionId, { at, sections })
  bump()
}

/** Sends the worktree's Context block to the session, and says whether it went now or waits its turn. */
export async function sendContext(api: Pick<AgentsApi, 'post'>, sessionId: string): Promise<string> {
  const { queued, sections } = await api.post<ContextSent>(`/v1/sessions/${sessionId}/context`)
  recordSent(sessionId, sections)
  return queued ? 'Queued. It goes to Claude when it is free.' : 'Sent.'
}

/** Whether the session has what would be sent now, counting the sections that differ. */
export function syncStatus(sessionId: string, current: Record<string, string>): SyncStatus {
  version()
  const record = sent.get(sessionId)
  if (!record) return { kind: 'never' }
  const keys = new Set([...Object.keys(record.sections), ...Object.keys(current)])
  const changes = [...keys].filter((key) => record.sections[key] !== current[key]).length
  return changes ? { kind: 'stale', at: record.at, changes } : { kind: 'synced', at: record.at }
}

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export function pillText(status: SyncStatus, now = Date.now()): string {
  if (status.kind === 'never') return 'Not sent yet'
  if (status.kind === 'stale') return `${plural(status.changes, 'change')} since you sent it`
  const minutes = Math.round((now - status.at) / 60_000)
  return minutes < 1 ? 'Sent just now' : `Sent ${minutes}m ago`
}

export function pickTarget(worktreeId: string, sessionId: string): void {
  targets.set(worktreeId, sessionId)
  bump()
}

/** The session a send goes to: the one picked for the worktree while it runs, otherwise the most recent. */
export function targetFor(worktreeId: string, sessions: Session[]): Session | undefined {
  version()
  const live = sessions.filter((s) => s.worktreeId === worktreeId && s.closedAt == null)
  return live.find((s) => s.id === targets.get(worktreeId)) ?? live.reduce<Session | undefined>((latest, s) => (!latest || s.createdAt > latest.createdAt ? s : latest), undefined)
}

/** Forgets every send and pick, for tests. */
export function forgetContextSync(): void {
  sent.clear()
  targets.clear()
  bump()
}
