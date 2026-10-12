import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { SourceConnection } from '@gouda/plugin-sources/contract.ts'
import { TOKEN } from './fixtures.ts'
import { bootRollbar, connectRollbar } from './support.ts'

let booted: Awaited<ReturnType<typeof bootRollbar>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

const boot = async (options: Parameters<typeof bootRollbar>[0] = {}) => (booted = await bootRollbar(options))
const connections = async () => (await booted!.svc.get('/v1/sources/connections')).body as SourceConnection[]

test('Rollbar offers a read token field, says where to find it, and maps connections whole', async () => {
  const { svc } = await boot()
  expect((await svc.get('/v1/sources/providers')).body).toEqual([{
    id: 'rollbar',
    label: 'Rollbar',
    fields: [{ id: 'token', label: 'Project access token (read)', placeholder: 'read token…', secret: true }],
    hint: 'Rollbar → project → Settings → Project Access Tokens (read scope). One connection per project.',
    wholeConnection: true,
  }])
})

test('connecting checks the token against the project, sends it in its header, and keeps it sealed', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-rollbar-'))
  const { svc, rollbar } = await boot({ dataDir })
  const conn = await connectRollbar(svc)
  expect(conn).toEqual({ id: expect.any(String), provider: 'rollbar', label: 'Rollbar · web', account: 'web', status: 'connected', createdAt: expect.any(Number) })
  expect(rollbar.state.requests).toEqual([{ path: '/api/1/project', token: TOKEN }])

  const stored = readdirSync(dataDir).filter((file) => file.startsWith('sources.sqlite')).map((file) => readFileSync(join(dataDir, file)))
  expect(stored.length).toBeGreaterThan(0)
  for (const bytes of stored) expect(bytes.includes(Buffer.from(TOKEN))).toBe(false)
})

test('a token Rollbar turns down is refused and nothing is kept', async () => {
  const { svc } = await boot()
  const res = await svc.post('/v1/sources/connections', { provider: 'rollbar', fields: { token: 'rb_wrong' } })
  expect(res).toEqual({ status: 401, body: { error: 'needs_auth', message: 'Rollbar turned down this token.' } })
  expect(await connections()).toEqual([])
})

test('a token Rollbar later turns down marks the connection, and Rollbar being down or busy does not', async () => {
  const { svc, rollbar } = await boot()
  const conn = await connectRollbar(svc)

  rollbar.state.failNext = 500
  expect((await svc.post(`/v1/sources/connections/${conn.id}/test`)).body).toMatchObject({ error: 'rollbar_unavailable' })
  rollbar.state.failNext = 429
  expect((await svc.post(`/v1/sources/connections/${conn.id}/test`))).toMatchObject({ status: 429, body: { error: 'rollbar_rate_limited' } })
  expect(await connections()).toEqual([conn])

  rollbar.state.failNext = 403
  expect((await svc.post(`/v1/sources/connections/${conn.id}/test`)).body).toEqual({ error: 'needs_auth', message: 'Rollbar turned down this token.' })
  expect(await connections()).toEqual([{ ...conn, status: 'needs-auth' }])

  expect((await svc.post(`/v1/sources/connections/${conn.id}/test`)).body).toEqual(conn)
})

test('each project is its own connection, offering itself as its one scope', async () => {
  const { svc, rollbar } = await boot()
  rollbar.state.projects.set('rb_read_api', { project: { id: 78, name: 'api' }, items: [], instances: {} })
  const web = await connectRollbar(svc)
  const api = await connectRollbar(svc, 'rb_read_api')
  expect((await connections()).map((c) => c.label)).toEqual(['Rollbar · web', 'Rollbar · api'])
  expect((await svc.get(`/v1/sources/connections/${web.id}/scopes`)).body).toEqual([{ id: '77', label: 'web' }])
  expect((await svc.get(`/v1/sources/connections/${api.id}/scopes`)).body).toEqual([{ id: '78', label: 'api' }])
})
