import type { EventBus } from '@gouda/server/events.ts'
import type { ChecksSettled } from '../contract.ts'

export type CheckWatchOptions = {
  intervalMs: number
  /** The worktree's pull request's head commit checks, once they have all finished, or null. */
  read(worktreeId: string): Promise<ChecksSettled | null>
}

/**
 * The worktrees whose pull request checks are watched, and by how many. Once started, each is read
 * when its first watcher arrives and then every interval, and each verdict on a head commit is
 * published once, however often the worktree stops and starts being watched.
 */
export class CheckWatch {
  readonly #options: CheckWatchOptions
  readonly #watchers = new Map<string, number>()
  readonly #announced = new Map<string, string>()
  readonly #reading = new Map<string, Promise<void>>()
  readonly #polls = new Set<() => void>()
  #events: EventBus | null = null
  #timer: ReturnType<typeof setInterval> | null = null

  constructor(options: CheckWatchOptions) {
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
      .then((settled) => {
        if (!settled || !this.#watchers.has(worktreeId)) return
        const verdict = `${settled.headSha}:${settled.state}`
        if (this.#announced.get(worktreeId) === verdict) return
        this.#announced.set(worktreeId, verdict)
        this.#events?.publish('github:checks-settled', settled satisfies ChecksSettled)
      })
      // GitHub that can't be reached, or a pull request it can't find, is read again next time.
      .catch(() => {})
      .finally(() => this.#reading.delete(worktreeId))
    this.#reading.set(worktreeId, reading)
  }
}
