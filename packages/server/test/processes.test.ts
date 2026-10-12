import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { CHILDREN_FILE, ProcessRegistry } from '../src/processes.ts'
import { waitFor } from './helpers.ts'
import { bootService, type TestService } from './testkit.ts'

type Entry = { pid: number; pgid: number; started: string; command: string }

const groups: number[] = []
const folders: string[] = []
let svc: TestService | null = null
afterEach(async () => {
  await svc?.close()
  svc = null
  for (const pgid of groups.splice(0)) if (alive(pgid)) process.kill(-pgid, 'SIGKILL')
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

const alive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

const folder = () => {
  const path = mkdtempSync(join(tmpdir(), 'gouda-children-'))
  folders.push(path)
  return path
}

/** A detached group of the test's own, as the service's commands are. */
const group = (script: string): number => {
  const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' })
  child.unref()
  groups.push(child.pid!)
  return child.pid!
}

const mirrored = (dataDir: string): Entry[] => {
  const file = join(dataDir, CHILDREN_FILE)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Entry[]) : []
}

/** What a service that crashed left in its data folder: the group, as its registry mirrored it. */
async function leftBehind(dataDir: string, script: string): Promise<{ pgid: number; entry: Entry }> {
  const pgid = group(script)
  new ProcessRegistry({ file: join(dataDir, CHILDREN_FILE), snapshotMs: 60_000 }).add(pgid)
  const entry = await waitFor(async () => mirrored(dataDir).find((e) => e.pgid === pgid))
  return { pgid, entry }
}

test('a group a crashed service left running is stopped when the next one starts', async () => {
  const dataDir = folder()
  const { pgid } = await leftBehind(dataDir, 'sleep 600 & wait')

  svc = await bootService({ dataDir })
  expect(alive(pgid)).toBe(false)
  expect(mirrored(dataDir)).toEqual([])
})

test('a pid that now leads another command, or started at another time, is left alone', async () => {
  const dataDir = folder()
  const { pgid: renamed, entry: first } = await leftBehind(dataDir, 'sleep 600 & wait')
  const { pgid: restarted, entry: second } = await leftBehind(dataDir, 'sleep 601 & wait')
  writeFileSync(join(dataDir, CHILDREN_FILE), JSON.stringify([
    { ...first, command: 'something else' },
    { ...second, started: 'Thu Jan  1 00:00:00 2015' },
  ]))

  svc = await bootService({ dataDir })
  expect(alive(renamed)).toBe(true)
  expect(alive(restarted)).toBe(true)
})

test('a command its shell hands over to is mirrored as that command, so the sweep still knows it', async () => {
  const dataDir = folder()
  const pgid = group('sleep 0.3; exec sleep 600')
  new ProcessRegistry({ file: join(dataDir, CHILDREN_FILE), snapshotMs: 1_000 }).add(pgid)
  await waitFor(async () => mirrored(dataDir).find((e) => e.pgid === pgid && e.command === 'sleep 600'))

  await new ProcessRegistry({ file: join(dataDir, CHILDREN_FILE) }).sweep()
  expect(alive(pgid)).toBe(false)
})

test('the mirror drops a child once it exits', async () => {
  const dataDir = folder()
  const registry = new ProcessRegistry({ file: join(dataDir, CHILDREN_FILE) })
  const pgid = group('sleep 600')
  const { release } = registry.add(pgid)
  await waitFor(async () => mirrored(dataDir).some((e) => e.pgid === pgid))

  release()
  expect(mirrored(dataDir)).toEqual([])
})

test('a child added once the registry has started stopping everything is stopped too', async () => {
  const registry = new ProcessRegistry({ graceMs: 500 })
  registry.add(group("trap '' TERM; while :; do sleep 1; done"))
  await new Promise((resolve) => setTimeout(resolve, 200))
  const stopping = registry.killAll()
  await new Promise((resolve) => setTimeout(resolve, 200))
  const pgid = group('sleep 600')
  registry.add(pgid)
  await stopping

  await waitFor(async () => !alive(pgid), 2_000)
})
