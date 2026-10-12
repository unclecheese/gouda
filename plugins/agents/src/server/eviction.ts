export const IDLE_MS = 15 * 60_000
export const MAX_DRIVERS = 6

export type EvictionDeps = {
  /** How long a session sits idle before its driver stops. */
  idleMs?: number
  /** How many drivers run at once before the least recently used idle one stops. */
  maxDrivers?: number
  /** Whether the session's driver is doing or waiting on nothing. */
  idle(sessionId: string): boolean
  /** Whether the session has a driver running. */
  running(sessionId: string): boolean
  /** Stops the session's driver, if it's still idle. */
  release(sessionId: string): void
}

/**
 * When idle sessions' drivers stop, so they don't each hold a Claude: once a session has sat idle long enough,
 * and, while more than the cap run, the least recently used idle one.
 */
export class Eviction {
  readonly #deps: EvictionDeps
  /** Sessions, least recently used first, each with the timer stopping its driver once it has sat idle long enough. */
  readonly #sessions = new Map<string, NodeJS.Timeout | null>()

  constructor(deps: EvictionDeps) {
    this.#deps = deps
  }

  /** Marks a session as just used: last to stop at the cap, and its idle stop put off until `idleLater`. */
  touch(sessionId: string): void {
    this.cancel(sessionId)
    this.#sessions.delete(sessionId)
    this.#sessions.set(sessionId, null)
  }

  /** Starts the session's idle clock, if it's idle. */
  idleLater(sessionId: string): void {
    this.cancel(sessionId)
    if (!this.#sessions.has(sessionId)) this.#sessions.set(sessionId, null)
    if (!this.#deps.idle(sessionId)) return
    const timer = setTimeout(() => this.#deps.release(sessionId), this.#deps.idleMs ?? IDLE_MS)
    timer.unref()
    this.#sessions.set(sessionId, timer)
  }

  /** Stops the session's idle clock. */
  cancel(sessionId: string): void {
    const timer = this.#sessions.get(sessionId)
    if (!timer) return
    clearTimeout(timer)
    this.#sessions.set(sessionId, null)
  }

  /** Forgets a session whose driver has stopped for good. */
  forget(sessionId: string): void {
    this.cancel(sessionId)
    this.#sessions.delete(sessionId)
  }

  /** Stops the least recently used idle drivers, other than the session's just started, while more than the cap run. */
  trim(started: string): void {
    const running = [...this.#sessions.keys()].filter((sessionId) => this.#deps.running(sessionId))
    let over = running.length - (this.#deps.maxDrivers ?? MAX_DRIVERS)
    for (const sessionId of running) {
      if (over <= 0) return
      if (sessionId === started || !this.#deps.idle(sessionId)) continue
      over--
      this.#deps.release(sessionId)
    }
  }
}
