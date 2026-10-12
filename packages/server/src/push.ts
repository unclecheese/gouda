import { forkPullOn, type Worktree } from '@gouda/protocol/domain.ts'
import { GitError, PushError, type PushFailure } from './git.ts'
import { conflict } from './http.ts'
import type { ServiceContext } from './service.ts'

/** What the user reads when git couldn't reach the remote, for any command that talks to one. */
export const REMOTE_MESSAGES: Record<'no_remote' | 'auth', string> = {
  no_remote: 'This repository has no remote. Add one named origin, then try again.',
  auth: "Git couldn't sign in to the remote. Check your git credentials, then try again.",
}

const PUSH_MESSAGES: Record<Exclude<PushFailure, 'lease_stale'>, string> = {
  rejected: "The remote has commits this branch doesn't. Pull them in, then push again.",
  ...REMOTE_MESSAGES,
}

/** What the user reads for a failed push: the remote's own reason when it refused the push outright. */
function pushMessage(error: PushError): string {
  const refused = error.stderr.match(/! \[remote rejected\][^(\n]*\(([^)\n]+)\)/)
  if (refused) return `The remote refused the push (${refused[1]}).`
  if (error.rewritten) return `This branch was rewritten since it was pushed, by a rebase or an amend, so ${error.remote}'s copy no longer fits. Force push to replace it.`
  if (error.reason === 'lease_stale') return `${error.remote}'s copy of this branch has moved since the last fetch, so a force push could lose commits. Fetch first, then try again.`
  if (error.reason === 'no_remote' && error.remote !== 'origin') return `This repository has no remote called ${error.remote}. Add it, or push somewhere else.`
  return PUSH_MESSAGES[error.reason]
}

/**
 * Pushes the worktree's branch, failing as a 409 that names why: `push_rejected`, `push_lease_stale`, `push_no_remote`,
 * `push_auth` or `push_failed`, or `fork_push` for a fork's pull request checked out read-only.
 */
export async function pushWorktree(ctx: ServiceContext, worktree: Worktree, options: { force?: boolean; remote?: string } = {}): Promise<void> {
  const fork = forkPullOn(worktree)
  if (fork != null) throw conflict('fork_push', `#${fork} comes from a fork, so this worktree is read-only: Gouda can’t push to the fork’s branch.`)
  try {
    await ctx.git.push(worktree.path, options)
  } catch (error) {
    if (error instanceof PushError) throw conflict(`push_${error.reason}`, pushMessage(error))
    if (error instanceof GitError) throw conflict('push_failed', error.stderr.trim() || error.message)
    throw error
  }
}
