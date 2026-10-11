import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createService } from '../src/service.ts'
import { DataDirLockedError, LOCK_FILE, lockDataDir, retryWhileLocked } from '../src/data-lock.ts'
import { bootService, type TestService } from './testkit.ts'

const running: TestService[] = []
const folders: string[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

async function folder() {
  const dir = await mkdtemp(join(tmpdir(), 'gouda-lock-'))
  folders.push(dir)
  return dir
}

async function boot(dataDir: string) {
  const svc = await bootService({ dataDir })
  running.push(svc)
  return svc
}

const start = (dataDir: string) => createService({ dataDir, dataKey: '0'.repeat(64), env: process.env })
const holder = (dataDir: string) => JSON.parse(readFileSync(join(dataDir, LOCK_FILE), 'utf8')) as Record<string, unknown>

/** A Node process that takes the lock on `dataDir` and holds it until killed. */
async function holdInAnotherProcess(dataDir: string) {
  const module = new URL('../src/data-lock.ts', import.meta.url).pathname
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { lockDataDir } from ${JSON.stringify(module)}
    lockDataDir(${JSON.stringify(dataDir)})
    console.log('held')
    setInterval(() => {}, 1000)
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(child.stdout!, 'data')
  expect(String(line).trim()).toBe('held')
  return child
}

/** A pid no process has any more. */
async function deadPid() {
  const child = spawn(process.execPath, ['-e', ''])
  await once(child, 'exit')
  return child.pid!
}

test('a second service on the same data folder is refused, naming the folder and the Gouda holding it', async () => {
  const dataDir = await folder()
  await boot(dataDir)

  const refused = (() => {
    try {
      start(dataDir)
    } catch (error) {
      return error
    }
  })()

  expect(refused).toBeInstanceOf(DataDirLockedError)
  expect((refused as Error).message).toBe(`Another Gouda (process ${process.pid}) is already using ${dataDir}. Quit it, then try again.`)
})

test('closing a service lets the next one have the folder', async () => {
  const dataDir = await folder()
  const first = await boot(dataDir)
  await first.close()

  const second = await boot(dataDir)
  expect((await second.get('/v1/health')).status).toBe(200)
})

test('a lock held by another live process is refused, and taken over once that process dies without letting go', async () => {
  const dataDir = await folder()
  const other = await holdInAnotherProcess(dataDir)
  try {
    expect(() => start(dataDir)).toThrow(`Another Gouda (process ${other.pid}) is already using ${dataDir}.`)
  } finally {
    other.kill('SIGKILL')
    await once(other, 'exit')
  }

  await boot(dataDir)
  expect(holder(dataDir).pid).toBe(process.pid)
})

test('a lock left by a process that has gone is stale and taken over', async () => {
  const dataDir = await folder()
  const first = await boot(dataDir)
  const left = { ...holder(dataDir), pid: await deadPid() }
  await first.close()
  writeFileSync(join(dataDir, LOCK_FILE), JSON.stringify(left))

  await boot(dataDir)
  expect(holder(dataDir).pid).toBe(process.pid)
})

test('two starters taking over the same stale lock leave exactly one of them holding it', async () => {
  const dataDir = await folder()
  writeFileSync(join(dataDir, LOCK_FILE), JSON.stringify({ pid: await deadPid(), bootedAt: Date.now(), id: 'gone' }))

  let second: { release(): void } | undefined
  const first = () => lockDataDir(dataDir, {
    beforeTakeover: () => {
      second = lockDataDir(dataDir)
    },
  })

  expect(first).toThrow(DataDirLockedError)
  second!.release()
  expect(existsSync(join(dataDir, LOCK_FILE))).toBe(false)
})

test('a lock from before the Mac last started is stale, whatever has its pid now', async () => {
  const dataDir = await folder()
  const first = await boot(dataDir)
  const left = holder(dataDir)
  await first.close()
  writeFileSync(join(dataDir, LOCK_FILE), JSON.stringify({ ...left, bootedAt: (left.bootedAt as number) - 86_400_000 }))

  await boot(dataDir)
  expect(holder(dataDir).bootedAt).not.toBe((left.bootedAt as number) - 86_400_000)
})

test('an unreadable lock is taken over', async () => {
  const dataDir = await folder()
  writeFileSync(join(dataDir, LOCK_FILE), 'not json')

  await boot(dataDir)
  expect(holder(dataDir).pid).toBe(process.pid)
})

test('closing lets go of the lock', async () => {
  const dataDir = await folder()
  const svc = await boot(dataDir)
  expect(existsSync(join(dataDir, LOCK_FILE))).toBe(true)

  await svc.close()
  expect(existsSync(join(dataDir, LOCK_FILE))).toBe(false)
})

test('a restart waits for the service on its way out, as a `node --watch` restart does', async () => {
  const dataDir = await folder()
  const old = await boot(dataDir)
  setTimeout(() => void old.close(), 300)

  const next = await retryWhileLocked(() => start(dataDir), { waitMs: 5_000 })
  try {
    expect(holder(dataDir).pid).toBe(process.pid)
  } finally {
    await next.close()
  }
})

test('a restart gives up once the folder stays locked', async () => {
  const dataDir = await folder()
  await boot(dataDir)

  await expect(retryWhileLocked(() => start(dataDir), { waitMs: 300 })).rejects.toBeInstanceOf(DataDirLockedError)
})
