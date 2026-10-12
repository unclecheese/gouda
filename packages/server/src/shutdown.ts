import type { Service } from './service.ts'

const DEADLINE_MS = 15_000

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
