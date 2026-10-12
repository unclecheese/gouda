import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { CachedSourceDetail } from '@gouda/plugin-sources/contract.ts'
import type { RollbarItemDetail, RollbarOccurrence } from '../src/contract.ts'
import { CAPS, occurrenceOf } from '../src/server/normalize.ts'
import { DETAIL_TTL_MS } from '../src/server/source.ts'
import { CRASH_INSTANCE, MESSAGE_INSTANCE, OVER_CAPS_INSTANCE, OVER_CAPS_ITEM, TOKEN } from './fixtures.ts'
import { bootRollbar, connectRollbar, errorPath } from './support.ts'

let booted: Awaited<ReturnType<typeof bootRollbar>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

let clock = Date.parse('2026-10-12T00:00:00.000Z')

const boot = async (options: Parameters<typeof bootRollbar>[0] = {}) => {
  booted = await bootRollbar({ now: () => clock, ...options })
  return { ...booted, conn: await connectRollbar(booted.svc) }
}

type Read = CachedSourceDetail<RollbarItemDetail> & { error?: string }

const itemRequests = () => booted!.rollbar.state.requests.filter((r) => /^\/api\/1\/item(_by_counter)?\//.test(r.path) && !r.path.includes('/instances'))

const SECRETS = /SECRET|jo@example|sam@example|203\.0\.113|user-123/

test('an error is read by its counter, with its facts, its occurrences newest first and the newest one whole', async () => {
  const { svc, conn, rollbar } = await boot()
  const res = await svc.get(errorPath(conn, '#142'))
  expect(res.status).toBe(200)
  const read = res.body as Read
  expect(read).toMatchObject({ provider: 'rollbar', connectionId: conn.id, identifier: '#142', title: 'TypeError: token is null', url: 'https://rollbar.com/item/9001/', stale: null })
  expect(read.detail).toMatchObject({ id: '9001', counter: 142, level: 'error', totalOccurrences: 1234, assignedTo: null, resolvedInVersion: null })
  expect(read.detail.occurrences).toEqual([
    {
      id: '555', occurredAt: 1_791_000_000_000, url: 'https://rollbar.com/occurrence/uuid/?uuid=aaaa-bbbb', kind: 'trace', exceptionClass: 'TypeError', message: 'token is null',
      request: { method: 'POST', url: 'https://app.example.test/api/login' }, environment: 'production', codeVersion: 'aabbcc1', person: 'jo',
    },
    {
      id: '554', occurredAt: 1_790_900_000_000, url: null, kind: 'trace', exceptionClass: 'TypeError', message: 'token is undefined',
      request: { method: 'GET', url: 'https://app.example.test/login' }, environment: 'staging', codeVersion: 'aabbcc0', person: 'sam',
    },
  ])
  expect(read.detail.newest).toEqual({
    id: '555',
    occurredAt: 1_791_000_000_000,
    url: 'https://rollbar.com/occurrence/uuid/?uuid=aaaa-bbbb',
    kind: 'trace',
    exceptionClass: 'TypeError',
    message: 'token is null',
    frames: [
      { filename: 'node_modules/express/lib/router.js', line: 280, column: null, method: 'handle', code: [], inProject: false },
      { filename: 'src/api/login.ts', line: 31, column: 5, method: 'login', code: [], inProject: true },
      {
        filename: 'src/auth/session.ts', line: 84, column: 12, method: 'readSession', inProject: true,
        code: [{ line: 82, text: 'a' }, { line: 83, text: 'b' }, { line: 84, text: 'return s.token' }, { line: 85, text: 'c' }, { line: 86, text: 'd' }],
      },
    ],
    request: { method: 'POST', url: 'https://app.example.test/api/login' },
    context: 'auth#login',
    environment: 'production',
    codeVersion: 'aabbcc1',
    platform: 'linux',
    language: 'javascript',
    framework: 'node',
    server: { host: 'api-2', branch: 'main' },
    person: 'jo',
    truncated: false,
  } satisfies RollbarOccurrence)
  expect(rollbar.state.requests.slice(1).map((r) => [r.path, r.token])).toEqual([
    ['/api/1/item_by_counter/142', TOKEN],
    ['/api/1/item/9001', TOKEN],
    ['/api/1/item/9001/instances?limit=50', TOKEN],
  ])
})

test('nothing outside the allowlist is kept: no headers, cookies, bodies, custom data, crash reports or emails', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-rollbar-'))
  const { svc, conn, rollbar } = await boot({ dataDir })
  rollbar.state.projects.get(TOKEN)!.instances[9001]!.push(MESSAGE_INSTANCE, CRASH_INSTANCE)
  const read = (await svc.get(errorPath(conn, '#142'))).body as Read
  expect(JSON.stringify(read)).not.toMatch(SECRETS)
  for (const file of readdirSync(dataDir).filter((f) => f.startsWith('sources.sqlite'))) {
    expect(readFileSync(join(dataDir, file)).toString('latin1')).not.toMatch(SECRETS)
  }
  expect(occurrenceOf(MESSAGE_INSTANCE)).toMatchObject({ kind: 'message', message: 'disk almost full', frames: [] })
  expect(occurrenceOf(CRASH_INSTANCE)).toMatchObject({ kind: 'crash-report', message: null, frames: [] })
  expect(JSON.stringify(occurrenceOf(CRASH_INSTANCE))).not.toMatch(SECRETS)
})

test('an occurrence over every cap is cut to fit, with control characters stripped, and says it was', () => {
  const occurrence = occurrenceOf(OVER_CAPS_INSTANCE)
  expect(occurrence.truncated).toBe(true)
  expect(occurrence.kind).toBe('trace-chain')
  expect(occurrence.frames.length).toBeLessThanOrEqual(CAPS.framesTotal)
  expect(new Set(occurrence.frames.map((f) => f.filename.split('-')[0])).size).toBeLessThanOrEqual(CAPS.traceChains)
  for (const frame of occurrence.frames) expect(frame.code.length).toBeLessThanOrEqual(CAPS.codeLinesPerFrame)
  expect(Buffer.byteLength(JSON.stringify(occurrence))).toBeLessThanOrEqual(CAPS.maxDetailBytes)
  for (const value of [occurrence.message!, occurrence.request!.url!]) {
    expect(Buffer.byteLength(value)).toBeLessThanOrEqual(CAPS.maxStringBytes + 3)
    // eslint-disable-next-line no-control-regex -- C0 controls are what must be gone.
    expect(value).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/)
  }
  expect(occurrence.exceptionClass).toBe('Error0')
  expect(JSON.stringify(occurrence)).not.toMatch(SECRETS)
})

test('a request URL keeps no query string or fragment, which can carry tokens and emails', () => {
  const withQuery = (url: string) => occurrenceOf({ id: 1, data: { request: { method: 'GET', url } } }).request!.url
  expect(withQuery('https://app.example.test/reset?token=SECRET-TOKEN&email=jo@example.test#done')).toBe('https://app.example.test/reset')
  expect(withQuery('/reset?token=SECRET-TOKEN')).toBe('/reset')
  expect(withQuery('https://app.example.test/login')).toBe('https://app.example.test/login')
})

test('frames over a cap are cut from the outer end, keeping where the error was thrown', () => {
  const frames = (length: number) => Array.from({ length }, (_, f) => ({ filename: `src/f${f}.ts`, lineno: f, method: `fn${f}`, in_app: true }))
  const capped = occurrenceOf({ id: 1, data: { body: { trace: { exception: { class: 'Error' }, frames: frames(CAPS.framesTotal + 50) } } } })
  expect(capped.frames).toHaveLength(CAPS.framesTotal)
  expect(capped.frames.at(-1)!.filename).toBe(`src/f${CAPS.framesTotal + 49}.ts`)
  expect(capped.truncated).toBe(true)

  const fitted = occurrenceOf(OVER_CAPS_INSTANCE)
  expect(fitted.frames.at(-1)!.filename).toBe('src/file9-29.ts')
})

test('an error whose detail runs over the cap keeps under it', async () => {
  const { svc, conn, rollbar } = await boot()
  const project = rollbar.state.projects.get(TOKEN)!
  project.items.push(OVER_CAPS_ITEM)
  project.instances[9003] = Array.from({ length: 50 }, (_, i) => ({ ...structuredClone(OVER_CAPS_INSTANCE), id: 700 + i }))
  const read = (await svc.get(errorPath(conn, '#300'))).body as Read
  expect(Buffer.byteLength(JSON.stringify(read.detail))).toBeLessThanOrEqual(CAPS.maxDetailBytes)
  expect(read.detail.newest).toMatchObject({ id: '700', truncated: true })
  expect(read.detail.occurrences[0]!.id).toBe('700')
  expect(Buffer.byteLength(read.title)).toBeLessThanOrEqual(CAPS.maxStringBytes + 3)
})

test('the detail is served from the cache for two minutes, then read again', async () => {
  const { svc, conn } = await boot()
  await svc.get(errorPath(conn, '#142'))
  const before = itemRequests().length
  clock += DETAIL_TTL_MS - 1
  await svc.get(errorPath(conn, '#142'))
  expect(((await svc.get(errorPath(conn, '142'))).body as Read).identifier).toBe('#142')
  expect(itemRequests()).toHaveLength(before)
  clock += 1
  await svc.get(errorPath(conn, '#142'))
  expect(itemRequests().length).toBeGreaterThan(before)
  expect(DETAIL_TTL_MS).toBe(120_000)
})

test('a counter Rollbar has no item for, or no counter at all, is not found', async () => {
  const { svc, conn } = await boot()
  expect((await svc.get(errorPath(conn, '#404'))).status).toBe(404)
  expect((await svc.get(errorPath(conn, 'ENG-42'))).status).toBe(404)
})

test('one occurrence is read on its own, but only one of the error it is asked under', async () => {
  const { svc, conn, rollbar } = await boot()
  const res = await svc.get(errorPath(conn, '#142', '/parts/554'))
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ id: '554', environment: 'staging', person: 'sam', frames: [{ filename: 'src/auth/session.ts', line: 80 }] })
  expect(JSON.stringify(res.body)).not.toMatch(SECRETS)
  expect(rollbar.state.requests.at(-1)!.path).toBe('/api/1/instance/554')

  expect((await svc.get(errorPath(conn, '#142', '/parts/600'))).status).toBe(404)
  expect((await svc.get(errorPath(conn, '#142', '/parts/999'))).status).toBe(404)
  expect((await svc.get(errorPath(conn, '#142', '/parts/..%2Fproject'))).status).toBe(404)
})

test('an occurrence asked under an item whose reads Rollbar turns down marks the connection', async () => {
  const { svc, conn, rollbar } = await boot()
  await svc.get(errorPath(conn, '#142'))
  rollbar.state.failNext = 401
  expect((await svc.get(errorPath(conn, '#142', '/parts/554'))).status).toBe(401)
  expect(((await svc.get('/v1/sources/connections')).body as Array<{ status: string }>)[0]!.status).toBe('needs-auth')
})
