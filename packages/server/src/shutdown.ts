import type { Service } from './service.ts'

/** How long each plugin's close step may take before shutdown moves on to the next. */
export const CLOSER_TIMEOUT_MS = 10_000
/**
 * How long closing may take in all, by default: one close step timing out, then the grace killing the children gets,
 * with room to spare. The desktop app passes its own in GOUDA_SHUTDOWN_DEADLINE_MS and waits a little longer than that
 * before it SIGKILLs the service.
 */
export const DEADLINE_MS = 15_000

/**
 * Closes the service and exits. If closing outlasts `deadlineMs`, its registered children are SIGKILLed and the
 * process exits non-zero, so a stuck step never keeps the data lock or the children alive.
 */
export async function shutdown(service: Service, deadlineMs = DEADLINE_MS): Promise<never> {
  setTimeout(() => {
    service.ctx.processes.killAllNow()
    process.exit(1)
  }, deadlineMs)
  await service.close()
  process.exit(0)
}
