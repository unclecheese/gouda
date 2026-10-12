import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { afterEach, expect, test } from 'vitest'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService | null = null
const groups: number[] = []
const folders: string[] = []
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

test('a closer that throws doesn\'t stop the closers after it', async () => {
  const ran: string[] = []
  svc = await bootService({
    plugins: [{
      id: 'probe',
      init(ctx) {
        ctx.onClose(() => void ran.push('last'))
        ctx.onClose(() => {
          throw new Error('boom')
        })
        ctx.onClose(async () => {
          throw new Error('async boom')
        })
      },
    }],
  })

  await svc.close()
  expect(ran).toEqual(['last'])
})

test('a closer that never settles is cut off by its timeout, and the closers after it still run', async () => {
  const ran: string[] = []
  svc = await bootService({
    closerTimeoutMs: 200,
    plugins: [{
      id: 'probe',
      init(ctx) {
        ctx.onClose(() => void ran.push('last'))
        ctx.onClose(() => new Promise<void>(() => {}))
      },
    }],
  })

  await svc.close()
  expect(ran).toEqual(['last'])
})

test('requests that arrive while the service shuts down get 503 and never reach a plugin', async () => {
  const handled: string[] = []
  let closing = () => {}
  const closerStarted = new Promise<void>((resolve) => (closing = resolve))
  let release = () => {}
  svc = await bootService({
    plugins: [{
      id: 'probe',
      init(ctx) {
        ctx.app.post('/v1/probe', (c) => {
          handled.push('spawn')
          return c.body(null, 204)
        })
        ctx.onClose(() => new Promise<void>((resolve) => {
          release = resolve
          closing()
        }))
      },
    }],
  })

  const closed = svc.close()
  await closerStarted
  const res = await svc.post('/v1/probe')
  release()
  await closed

  expect(res.status).toBe(503)
  expect(res.body).toMatchObject({ error: 'shutting_down' })
  expect(handled).toEqual([])
})

test('sockets opened while the service shuts down are refused with 503 and never reach a plugin', async () => {
  const handled: string[] = []
  let closing = () => {}
  const closerStarted = new Promise<void>((resolve) => (closing = resolve))
  let release = () => {}
  svc = await bootService({
    plugins: [{
      id: 'probe',
      init(ctx) {
        ctx.onSocket(/^\/v1\/probe$/, (ws) => {
          handled.push('spawn')
          ws.close()
        })
        ctx.onClose(() => new Promise<void>((resolve) => {
          release = resolve
          closing()
        }))
      },
    }],
  })

  const closed = svc.close()
  await closerStarted
  const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/probe?token=${svc.token}`)
  const outcome = await new Promise<string>((resolve) => {
    ws.once('open', () => resolve('open'))
    ws.once('error', () => resolve('error'))
    ws.once('unexpected-response', (_req, res) => resolve(String(res.statusCode)))
  })
  release()
  await closed

  expect(outcome).toBe('503')
  expect(handled).toEqual([])
})

test('a request still open when the service shuts down doesn\'t hold it up', async () => {
  let started = () => {}
  const requestStarted = new Promise<void>((resolve) => (started = resolve))
  svc = await bootService({
    plugins: [{
      id: 'probe',
      init(ctx) {
        ctx.app.get('/v1/hang', () => {
          started()
          return new Promise<Response>(() => {})
        })
      },
    }],
  })
  const open = svc.get('/v1/hang').catch(() => 'dropped')
  await requestStarted

  await svc.close()
  expect(await open).toBe('dropped')
}, 5_000)

test('a shutdown that outlasts its deadline kills the registered children and exits non-zero', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gouda-shutdown-'))
  folders.push(dataDir)
  const module = (name: string) => JSON.stringify(fileURLToPath(new URL(`../src/${name}`, import.meta.url)))
  const service = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'
    import { createService } from ${module('service.ts')}
    import { shutdown } from ${module('shutdown.ts')}
    const service = createService({
      dataDir: ${JSON.stringify(dataDir)},
      dataKey: '0'.repeat(64),
      env: process.env,
      closerTimeoutMs: 60_000,
      plugins: [{ id: 'stuck', init: (ctx) => ctx.onClose(() => new Promise(() => {})) }],
    })
    await service.listen(0)
    const child = spawn('/bin/sh', ['-c', 'sleep 600 & wait'], { detached: true, stdio: 'ignore' })
    service.ctx.processes.add(child.pid)
    console.log(child.pid)
    await shutdown(service, 300)
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(service.stdout!, 'data') as [Buffer]
  const pgid = Number(String(line).trim())
  groups.push(pgid)
  expect(alive(pgid)).toBe(true)

  const [code] = await once(service, 'exit') as [number]
  expect(code).toBe(1)
  expect(alive(pgid)).toBe(false)
})

test('a deadline that fires while shutdown waits out a group ignoring SIGTERM still SIGKILLs it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gouda-shutdown-'))
  folders.push(dataDir)
  const module = (name: string) => JSON.stringify(fileURLToPath(new URL(`../src/${name}`, import.meta.url)))
  const service = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'
    import { createService } from ${module('service.ts')}
    import { shutdown } from ${module('shutdown.ts')}
    const service = createService({ dataDir: ${JSON.stringify(dataDir)}, dataKey: '0'.repeat(64), env: process.env, killGraceMs: 60_000 })
    await service.listen(0)
    const child = spawn('/bin/sh', ['-c', "trap '' TERM; echo up; while :; do sleep 1; done"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    service.ctx.processes.add(child.pid)
    child.stdout.once('data', async () => {
      console.log(child.pid)
      await new Promise((resolve) => setTimeout(resolve, 300))
      await shutdown(service, 500)
    })
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(service.stdout!, 'data') as [Buffer]
  const pgid = Number(String(line).trim())
  groups.push(pgid)

  const [code] = await once(service, 'exit') as [number]
  expect(code).toBe(1)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(alive(pgid)).toBe(false)
})
