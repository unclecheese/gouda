import type { EventBus } from '@gouda/server/events.ts'
import type { ChecksSettled, PrConflicted } from '../contract.ts'

/** What one read of a worktree's pull request found: its head commit's checks, once they have all finished, and whether it conflicts with its base. */
export type PullReading = { settled: ChecksSettled | null; conflicted: PrConflicted | null }

export type PullWatcherOptions = {
  intervalMs: number
  /** Null when the worktree has no pull request. */
  read(worktreeId: string): Promise<PullReading | null>
}

/**
 * The worktrees whose pull requests are watched, and by how many. Once started, each is read when its
 * first watcher arrives and then every interval. Each verdict on a head commit's checks, and each head
 * commit that conflicts, is published once, however often the worktree stops and starts being watched.
 */
export class PullWatcher {
  readonly #options: PullWatcherOptions
  readonly #watchers = new Map<string, number>()
  readonly #settled = new Map<string, string>()
  readonly #conflicted = new Map<string, string>()
  readonly #reading = new Map<string, Promise<void>>()
  readonly #polls = new Set<() => void>()
  #events: EventBus | null = null
  #timer: ReturnType<typeof setInterval> | null = null

  constructor(options: PullWatcherOptions) {
    this.#options = options
  }

  watch(worktreeId: string): () => void {
    const watchers = this.#watchers.get(worktreeId) ?? 0
    this.#watchers.set(worktreeId, watchers + 1)
    if (!watchers) this.#read(worktreeId)
    let watching = true
    return () => {
      if (!watching) return
      watching = false
      const left = this.#watchers.get(worktreeId)! - 1
      if (left) return void this.#watchers.set(worktreeId, left)
      this.#watchers.delete(worktreeId)
    }
  }

  /** Hears each poll before it reads, so a watcher can start or stop watching first. Returns the way to stop. */
  onPoll(listener: () => void): () => void {
    this.#polls.add(listener)
    return () => this.#polls.delete(listener)
  }

  start(events: EventBus): void {
    this.#events = events
    if (this.#timer) return
    this.#timer = setInterval(() => this.#poll(), this.#options.intervalMs)
    this.#poll()
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
    this.#events = null
    await Promise.all(this.#reading.values())
  }

  #poll(): void {
    for (const listener of this.#polls) listener()
    for (const worktreeId of this.#watchers.keys()) this.#read(worktreeId)
  }

  #read(worktreeId: string): void {
    if (!this.#events || this.#reading.has(worktreeId)) return
    const reading = this.#options.read(worktreeId)
      .then((found) => {
        if (!found || !this.#watchers.has(worktreeId)) return
        const { settled, conflicted } = found
        if (settled) this.#once(this.#settled, worktreeId, `${settled.headSha}:${settled.state}`, 'github:checks-settled', settled satisfies ChecksSettled)
        if (conflicted) this.#once(this.#conflicted, worktreeId, conflicted.headSha, 'github:pr-conflicted', conflicted satisfies PrConflicted)
      })
      // GitHub that can't be reached, or a pull request it can't find, is read again next time.
      .catch(() => {})
      .finally(() => this.#reading.delete(worktreeId))
    this.#reading.set(worktreeId, reading)
  }

  /** Publishes `payload` on `channel` unless `key` is what `announced` last published for the worktree. */
  #once(announced: Map<string, string>, worktreeId: string, key: string, channel: string, payload: unknown): void {
    if (announced.get(worktreeId) === key) return
    announced.set(worktreeId, key)
    this.#events?.publish(channel, payload)
  }
}
