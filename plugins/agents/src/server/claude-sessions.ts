import { realpath } from 'node:fs/promises'
import type { ExternalSession } from '../contract/external.ts'

const real = (path: string) => realpath(path).catch(() => path)

/** Claude Code's own sessions for a folder, the ones `claude --resume` would offer there. */
export async function listClaudeSessions(cwd: string): Promise<ExternalSession[]> {
  const { listSessions } = await import('@anthropic-ai/claude-agent-sdk')
  const here = await real(cwd)
  const sessions = await listSessions({ dir: cwd, includeWorktrees: false, includeProgrammatic: false })
  const inFolder = await Promise.all(sessions.map(async (s) => !s.cwd || (await real(s.cwd)) === here))
  return sessions
    .filter((_, i) => inFolder[i])
    .map((s) => ({ id: s.sessionId, title: s.customTitle || s.summary || s.firstPrompt || 'Untitled session', updatedAt: s.lastModified, gitBranch: s.gitBranch }))
}
