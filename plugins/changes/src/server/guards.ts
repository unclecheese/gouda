import { isLive, type Worktree } from '@gouda/protocol/domain.ts'
import { conflict } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'

/** What's working in a worktree, such as "Claude is working in this worktree.", or null when nothing is. */
export type WorktreeBusy = (worktreeId: string) => string | null

/** The worktree, refusing one that's archived or still being created. */
export function operable(ctx: ServiceContext, id: string): Worktree {
  const worktree = ctx.worktrees.get(id)
  if (!isLive(worktree)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
  return worktree
}

/** Refuses with `worktree_busy`, naming what's working in the worktree, unless the caller confirmed with `force`. */
export function refuseBusy(worktree: Worktree, busy: WorktreeBusy[], force: boolean): void {
  if (force) return
  for (const probe of busy) {
    const reason = probe(worktree.id)
    if (reason) throw conflict('worktree_busy', reason)
  }
}

/**
 * Lets one git action at a time hold each key: a worktree, so a pull and a discard never interleave, or a project,
 * whose worktrees share one stash list.
 */
export class GitLocks {
  readonly #held = new Set<string>()

  /** Runs `work` holding `key`'s lock, refusing with `worktree_busy` while another action holds it. */
  async hold<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.#held.has(key)) throw conflict('worktree_busy', 'Another git action is running.')
    this.#held.add(key)
    try {
      return await work()
    } finally {
      this.#held.delete(key)
    }
  }
}
