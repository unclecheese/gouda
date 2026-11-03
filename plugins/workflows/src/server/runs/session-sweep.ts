import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { TERMINAL_RUN } from '../../statuses.ts'
import type { RunRecord } from '../store.ts'

/** How long a finished run's sessions stay open as tabs, for a look at what its steps did. */
export const RUN_SESSIONS_KEPT_MS = 60 * 60_000

export type RunSessions = Pick<AgentsPlugin, 'openRunSessions' | 'closeRunSessions'>

/**
 * Closes the sessions of each run that ended, and that nothing has happened in, more than `keptMs` ago. A run still
 * going keeps its sessions open, and a retry opens a step's session again.
 */
export async function closeFinishedRunSessions(sessions: RunSessions, run: (runId: string) => RunRecord | undefined, keptMs: number, now = Date.now()): Promise<void> {
  for (const { runId, activeAt } of sessions.openRunSessions()) {
    const record = run(runId)
    if (record && !TERMINAL_RUN.has(record.status)) continue
    if (now - Math.max(record?.updatedAt ?? 0, activeAt) >= keptMs) await sessions.closeRunSessions(runId)
  }
}
