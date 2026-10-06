import { watch, type FSWatcher } from 'node:fs'
import type { GitStatus, Worktree } from '@gouda/protocol/domain.ts'
import type { EventBus } from './events.ts'
import type { Git } from './git.ts'
import type { WorktreeStore } from './worktrees.ts'

const DEBOUNCE_MS = 250
const POLL_MS = 15_000
const IGNORED = /(^|\/)(node_modules|\.turbo|dist|target|\.next)(\/|$)/

/** Keeps a git status per live worktree, refreshed on file changes and a slow poll, published on `git:status`. */
export class GitStatusObserver {
  readonly #git: Git
  readonly #events: EventBus
  readonly #worktrees: WorktreeStore
  readonly #statuses = new Map<string, GitStatus>()
  readonly #watchers = new Map<string, FSWatcher>()
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #poll: ReturnType<typeof setInterval>
  #closed = false

  constructor(deps: { git: Git; events: EventBus; worktrees: WorktreeStore }) {
    this.#git = deps.git
    this.#events = deps.events
    this.#worktrees = deps.worktrees
    this.#poll = setInterval(() => this.sync(), POLL_MS)
    this.#poll.unref()
    this.#events.subscribe((channel) => {
      if (channel === 'worktrees:changed') this.sync()
    })
    this.sync()
  }

  async status(worktreeId: string): Promise<GitStatus> {
    return this.#statuses.get(worktreeId) ?? (await this.refresh(this.#worktrees.get(worktreeId)))!
  }

  async all(): Promise<Record<string, GitStatus>> {
    const live = this.#live()
    await Promise.all(live.filter((w) => !this.#statuses.has(w.id)).map((w) => this.refresh(w)))
    return Object.fromEntries(live.flatMap((w) => (this.#statuses.has(w.id) ? [[w.id, this.#statuses.get(w.id)!]] : [])))
  }

  /** Re-reads every live worktree and reconciles watchers. */
  sync(): void {
    const live = this.#live()
    const ids = new Set(live.map((w) => w.id))
    for (const [id, watcher] of this.#watchers) {
      if (!ids.has(id)) {
        watcher.close()
        this.#watchers.delete(id)
        this.#statuses.delete(id)
      }
    }
    for (const worktree of live) {
      if (!this.#watchers.has(worktree.id)) this.#watch(worktree)
      void this.refresh(worktree)
    }
  }

  close(): void {
    this.#closed = true
    clearInterval(this.#poll)
    for (const watcher of this.#watchers.values()) watcher.close()
    for (const timer of this.#timers.values()) clearTimeout(timer)
  }

  async refresh(worktree: Worktree): Promise<GitStatus | null> {
    let status: GitStatus
    try {
      status = await this.#git.status(worktree.path)
    } catch {
      return null
    }
    if (this.#closed) return null
    const current = worktree.isPrimary ? this.#worktrees.list(worktree.projectId).find((w) => w.id === worktree.id) : undefined
    if (current && status.branch && status.branch !== current.branch) this.#worktrees.update(worktree.id, { branch: status.branch })
    const previous = this.#statuses.get(worktree.id)
    this.#statuses.set(worktree.id, status)
    if (JSON.stringify(previous) !== JSON.stringify(status)) {
      this.#events.publish('git:status', { worktreeId: worktree.id, status })
    }
    return status
  }

  #live(): Worktree[] {
    return this.#worktrees.list().filter((w) => w.archivedAt == null && w.provisioning == null)
  }

  #watch(worktree: Worktree): void {
    try {
      const watcher = watch(worktree.path, { recursive: true }, (_event, file) => {
        if (file && IGNORED.test(String(file))) return
        clearTimeout(this.#timers.get(worktree.id))
        this.#timers.set(worktree.id, setTimeout(() => void this.refresh(worktree), DEBOUNCE_MS))
      })
      watcher.on('error', () => {
        watcher.close()
        this.#watchers.delete(worktree.id)
      })
      this.#watchers.set(worktree.id, watcher)
    } catch {
      // A missing folder is reported by refresh() returning null; the poll retries.
    }
  }
}
