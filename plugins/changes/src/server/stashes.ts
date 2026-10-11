import type { Worktree } from '@gouda/protocol/domain.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { failing } from './failures.ts'
import type { GitChanges } from './git-changes.ts'
import { GitLocks } from './guards.ts'

/**
 * Writes to a repo's stash list, which every worktree of the repo shares, so one write runs per project at a time
 * and each tells the project's Stashes tabs on `changes:stashes`. A caller that changes the tree holds the worktree's
 * lock and asks what's working in it first.
 */
export class Stashes {
  readonly #git: GitChanges
  readonly #events: EventBus
  readonly #projectLocks = new GitLocks()

  constructor(git: GitChanges, events: EventBus) {
    this.#git = git
    this.#events = events
  }

  /** Stashes the worktree's changes, untracked files included, and returns the stash's SHA. */
  push(worktree: Worktree, message?: string): Promise<string> {
    return this.#write(worktree, () => this.#git.stash(worktree.path, message))
  }

  apply(worktree: Worktree, sha: string, pop: boolean): Promise<{ conflicted: boolean }> {
    return this.#write(worktree, () => this.#git.applyStash(worktree.path, sha, pop))
  }

  drop(worktree: Worktree, sha: string): Promise<void> {
    return this.#write(worktree, () => this.#git.dropStash(worktree.path, sha))
  }

  async #write<T>(worktree: Worktree, work: () => Promise<T>): Promise<T> {
    const done = await this.#projectLocks.hold(worktree.projectId, () => failing(work()))
    this.#events.publish('changes:stashes', { projectId: worktree.projectId })
    return done
  }
}
