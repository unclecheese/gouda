import { randomBytes } from 'node:crypto'
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'

export const LOCK_FILE = 'service.lock'

// The boot time read twice can differ by a second or so, and a clock change moves it too.
const SAME_BOOT_MS = 60_000
const ATTEMPTS = 3

type Holder = { pid: number; bootedAt: number; id: string }

export class DataDirLockedError extends Error {
  readonly pid: number

  constructor(dataDir: string, pid: number) {
    super(`Another Gouda (process ${pid}) is already using ${dataDir}. Quit it, then try again.`)
    this.pid = pid
  }
}

const bootedAt = () => Date.now() - uptime() * 1000

const read = (path: string): Holder | null => {
  try {
    const holder = JSON.parse(readFileSync(path, 'utf8')) as Partial<Holder>
    return typeof holder.pid === 'number' && typeof holder.bootedAt === 'number' && typeof holder.id === 'string' ? (holder as Holder) : null
  } catch {
    return null
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A lock from before the Mac last started is stale even when its pid has since gone to another process. */
const holds = (holder: Holder) => Math.abs(holder.bootedAt - bootedAt()) < SAME_BOOT_MS && alive(holder.pid)

/**
 * Moves a stale lock out of the way. Another starter may have taken it over since it was read, so what was moved is
 * checked, and put back when it's their live lock rather than the stale one.
 */
const setAside = (path: string, stale: Holder | null, aside: string) => {
  try {
    renameSync(path, aside)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    if (read(aside)?.id !== stale?.id) linkSync(aside, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    rmSync(aside, { force: true })
  }
}

/**
 * Takes the data folder for this process, so two services never run the same schedules twice. The lock is a pid file,
 * written whole before it's linked into place; one whose process has gone is stale and taken over.
 */
export function lockDataDir(dataDir: string, { beforeTakeover }: { beforeTakeover?: () => void } = {}): { release(): void } {
  const path = join(dataDir, LOCK_FILE)
  const mine: Holder = { pid: process.pid, bootedAt: bootedAt(), id: randomBytes(8).toString('hex') }
  const draft = `${path}.${mine.id}`
  writeFileSync(draft, JSON.stringify(mine))
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        linkSync(draft, path)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const holder = read(path)
      if (holder && holds(holder)) throw new DataDirLockedError(dataDir, holder.pid)
      if (attempt === ATTEMPTS) throw new Error(`Gouda couldn't take the lock in ${dataDir}.`)
      beforeTakeover?.()
      setAside(path, holder, `${draft}.stale`)
    }
  } finally {
    rmSync(draft, { force: true })
  }
  return {
    release() {
      if (read(path)?.id === mine.id) rmSync(path, { force: true })
    },
  }
}

/** Tries `start` again while the folder is locked, giving a service on its way out, as in a `node --watch` restart, time to let go. */
export async function retryWhileLocked<T>(start: () => T, { waitMs, everyMs = 100 }: { waitMs: number; everyMs?: number }): Promise<T> {
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      return start()
    } catch (error) {
      if (!(error instanceof DataDirLockedError) || Date.now() >= deadline) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs))
  }
}
