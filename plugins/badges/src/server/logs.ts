import { randomUUID } from 'node:crypto'
import type { EventBus } from '@gouda/server/events.ts'
import type { BadgeActionLog, BadgeActionOutput } from '../contract.ts'

const KEEP = 20
const OUTPUT_CHARS = 200_000

/** The command actions each worktree has run while the service has, its newest first, saying as each starts, puts out and ends. */
export class ActionLogs {
  readonly #events: EventBus
  readonly #logs = new Map<string, BadgeActionLog[]>()

  constructor(events: EventBus) {
    this.#events = events
  }

  list(worktreeId: string): BadgeActionLog[] {
    return (this.#logs.get(worktreeId) ?? []).map((log) => ({ ...log }))
  }

  start(worktreeId: string, badge: string, action: string, command: string): BadgeActionLog {
    const log: BadgeActionLog = { id: randomUUID(), worktreeId, badge, action, command, status: 'running', output: '', error: null, startedAt: Date.now(), endedAt: null }
    this.#logs.set(worktreeId, [log, ...(this.#logs.get(worktreeId) ?? [])].slice(0, KEEP))
    this.#events.publish('badges:action-log', { ...log } satisfies BadgeActionLog)
    return log
  }

  output(log: BadgeActionLog, text: string): void {
    log.output = (log.output + text).slice(-OUTPUT_CHARS)
    this.#events.publish('badges:action-output', { worktreeId: log.worktreeId, logId: log.id, text } satisfies BadgeActionOutput)
  }

  /** Ends the log, failed with `error`, or done without one. */
  end(log: BadgeActionLog, error: string | null): void {
    log.status = error == null ? 'done' : 'failed'
    log.error = error
    log.endedAt = Date.now()
    this.#events.publish('badges:action-log', { ...log } satisfies BadgeActionLog)
  }
}
