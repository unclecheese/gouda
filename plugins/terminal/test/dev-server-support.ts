import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'

const FIXTURE = fileURLToPath(new URL('./fixtures/dev-server.mjs', import.meta.url))

/** The fixture dev server's command, with its flags. */
export const serve = (flags = '') => `'${process.execPath}' '${FIXTURE}' ${flags}`

const running: TestService[] = []
const scratch: string[] = []
const pids: number[] = []
const listeners: Server[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((svc) => svc.close()))
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL')
  for (const server of listeners.splice(0)) server.close()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Closes `svc` after the test, if the test hasn't. */
export const closeAfter = (svc: TestService) => void running.push(svc)

/** Closes `svc` now, rather than after the test. */
export const closeNow = (svc: TestService) => running.splice(running.indexOf(svc), 1)[0]!.close()

/** Closes `server` after the test. */
export const closeServerAfter = (server: Server) => void listeners.push(server)

/** A folder removed after the test. */
export function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gouda-dev-'))
  scratch.push(dir)
  return dir
}

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Whether `pid` is gone, allowing a killed process a moment to be reaped. */
export const gone = (pid: number) => waitFor(async () => !alive(pid), 1_000).then(() => true, () => false)

/**
 * A path for the fixture to write a pid to, a reader that waits for it (other than `not`), and a wait for a
 * grandchild to be running. Whatever pid it reads is killed after the test.
 */
export function pidFile(name: string) {
  const path = join(scratchDir(), `${name}.pid`)
  const read = (not?: number) =>
    waitFor(async () => {
      try {
        const pid = Number(readFileSync(path, 'utf8'))
        if (!pid || pid === not) return null
        pids.push(pid)
        return pid
      } catch {
        return null
      }
    }, 5_000)
  const up = () => waitFor(async () => existsSync(`${path}.up`), 5_000)
  return { path, read, up }
}
