import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { TERMINAL_RUN } from '../../statuses.ts'
import type { RunRecord } from '../store.ts'

/** How long a finished run's sessions in its own worktree stay open as tabs, for a look at what its steps did. */
export const RUN_SESSIONS_KEPT_MS = 60 * 60_000

export type RunSessions = Pick<AgentsPlugin, 'openRunSessions' | 'closeRunSessions'>

/**
 * Closes the sessions each run that ended started in its own worktree, once nothing has happened in them for
 * `keptMs`. Its sessions in a worktree it checked out or was pointed at, such as a review's, stay until they're
 * closed by hand, as do those of a run no longer on record. A run still going keeps its sessions open, and a retry
 * opens a step's session again.
 */
export async function closeFinishedRunSessions(sessions: RunSessions, run: (runId: string) => RunRecord | undefined, keptMs: number, now = Date.now()): Promise<void> {
  for (const { runId, worktreeId, activeAt } of sessions.openRunSessions()) {
    const record = run(runId)
    if (!record || !TERMINAL_RUN.has(record.status) || record.worktreeId !== worktreeId) continue
    if (now - Math.max(record.updatedAt, activeAt) >= keptMs) await sessions.closeRunSessions(runId, worktreeId)
  }
}
