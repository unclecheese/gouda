import type { Worktree } from '@gouda/protocol/domain.ts'
import { GitError, PushError } from '@gouda/server/git.ts'
import { conflict } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'

/** Pushes the worktree's branch, failing as a 409 that names why: `push_rejected`, `push_no_remote`, `push_auth` or `push_failed`. */
export async function pushWorktree(ctx: ServiceContext, worktree: Worktree): Promise<void> {
  try {
    await ctx.git.push(worktree.path)
  } catch (error) {
    if (error instanceof PushError) throw conflict(`push_${error.reason}`, error.message)
    if (error instanceof GitError) throw conflict('push_failed', error.stderr.trim() || error.message)
    throw error
  }
}
