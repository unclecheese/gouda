import type { EventBus } from '@gouda/server/events.ts'
import type { UsageReader } from '@gouda/server/claude.ts'
import type { PlanLimit, PlanLimits } from '../contract/limits.ts'
import type { SessionStore } from './store.ts'

export type UsageTiming = {
  /** How long a read may take before it's stopped. */
  timeoutMs: number
  /** The least time between reads a finished turn asks for. */
  gapMs: number
  /** How often usage is read while a window is in use. */
  pollMs: number
}

export const USAGE_TIMING: UsageTiming = { timeoutMs: 10_000, gapMs: 60_000, pollMs: 5 * 60_000 }

export type PlanUsageDeps = {
  store: SessionStore
  events: EventBus
  /** Reads Claude's plan usage. Without one, the limits are only the readings Claude sends during turns. */
  read: UsageReader | null
  timing?: Partial<UsageTiming>
}

/**
 * The plan limits the usage meter shows: Claude's plan usage, read one at a time when the service starts,
 * after turns and while a window is in use, merged with the readings Claude sends during turns. A read that
 * fails or times out leaves the last limits.
 */
export class PlanUsage {
  readonly #deps: PlanUsageDeps
  readonly #timing: UsageTiming
  #available = true
  #reading: AbortController | null = null
  #lastRead = -Infinity
  /** Set when a read is asked for while one is under way, so another follows it. */
  #again = false
  #later: NodeJS.Timeout | null = null
  #poll: NodeJS.Timeout | null = null
  #stopped = false

  constructor(deps: PlanUsageDeps) {
    this.#deps = deps
    this.#timing = { ...USAGE_TIMING, ...deps.timing }
  }

  limits(): PlanLimits {
    return this.#available ? { available: true, limits: this.#deps.store.limits() } : { available: false, limits: [] }
  }

  /** Records a reading Claude sent during a turn. */
  record(reading: Omit<PlanLimit, 'at'>): void {
    this.#deps.store.recordLimit(reading)
    this.#publish()
  }

  /** Reads usage now, or once the gap since the last read has passed. */
  refresh(): void {
    if (this.#stopped || !this.#deps.read) return
    if (this.#reading) {
      this.#again = true
      return
    }
    const wait = this.#lastRead + this.#timing.gapMs - Date.now()
    if (wait <= 0) void this.#read(this.#deps.read)
    else this.#later ??= setTimeout(() => {
      this.#later = null
      this.refresh()
    }, wait)
  }

  stop(): void {
    this.#stopped = true
    if (this.#later) clearTimeout(this.#later)
    if (this.#poll) clearTimeout(this.#poll)
    this.#reading?.abort()
  }

  async #read(read: UsageReader): Promise<void> {
    const controller = new AbortController()
    this.#reading = controller
    this.#lastRead = Date.now()
    const timer = setTimeout(() => controller.abort(), this.#timing.timeoutMs)
    try {
      const gaveUp = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }))
      const usage = await Promise.race([read(controller.signal), gaveUp])
      if (this.#stopped) return
      this.#available = usage.available
      if (usage.available) {
        for (const { window, utilization, resetsAt } of usage.windows) {
          this.#deps.store.recordLimit({ window, utilization, resetsAt, status: utilization != null && utilization >= 100 ? 'rejected' : 'allowed' })
        }
      }
      this.#publish()
    } catch {
      // The last limits stand, with the readings Claude sends during turns.
    } finally {
      clearTimeout(timer)
      this.#reading = null
      this.#next()
    }
  }

  /** Follows a read with the one asked for meanwhile, and polls while a window is in use. */
  #next(): void {
    if (this.#stopped) return
    if (this.#poll) clearTimeout(this.#poll)
    this.#poll = null
    const now = Date.now()
    const inUse = this.limits().limits.some((l) => (l.utilization ?? 0) > 0 && (l.resetsAt == null || l.resetsAt > now))
    if (inUse) this.#poll = setTimeout(() => {
      this.#poll = null
      this.refresh()
    }, this.#timing.pollMs)
    if (this.#again) {
      this.#again = false
      this.refresh()
    }
  }

  #publish(): void {
    this.#deps.events.publish('agents:limits', this.limits())
  }
}
