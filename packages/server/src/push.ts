import type { Worktree } from '@gouda/protocol/domain.ts'
import { GitError, PushError, type PushFailure } from './git.ts'
import { conflict } from './http.ts'
import type { ServiceContext } from './service.ts'

const PUSH_MESSAGES: Record<PushFailure, string> = {
  rejected: "The remote has commits this branch doesn't. Pull them in, then push again.",
  lease_stale: "origin's copy of this branch has moved since the last fetch, so a force push could lose commits. Fetch first, then try again.",
  no_remote: 'This repository has no remote to push to. Add one named origin, then push again.',
  auth: "Git couldn't sign in to the remote. Check your git credentials, then push again.",
}

/** What the user reads for a failed push: the remote's own reason when it refused the push outright. */
function pushMessage(error: PushError): string {
  const refused = error.stderr.match(/! \[remote rejected\][^(\n]*\(([^)\n]+)\)/)
  return refused ? `The remote refused the push (${refused[1]}).` : PUSH_MESSAGES[error.reason]
}

/**
 * Pushes the worktree's branch, failing as a 409 that names why: `push_rejected`, `push_no_remote`, `push_auth` or `push_failed`,
 * or `lease_stale` when a force push finds origin moved since the last fetch.
 */
export async function pushWorktree(ctx: ServiceContext, worktree: Worktree, options: { force?: boolean } = {}): Promise<void> {
  try {
    await ctx.git.push(worktree.path, options)
  } catch (error) {
    if (error instanceof PushError) throw conflict(error.reason === 'lease_stale' ? 'lease_stale' : `push_${error.reason}`, pushMessage(error))
    if (error instanceof GitError) throw conflict('push_failed', error.stderr.trim() || error.message)
    throw error
  }
}
