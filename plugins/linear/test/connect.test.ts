import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { SourceConnection } from '@gouda/plugin-sources/contract.ts'
import { bootLinear, connectLinear, type StubLinear } from './support.ts'
import { stubLinear } from './stub-linear.ts'

let booted: Awaited<ReturnType<typeof bootLinear>> | undefined
let stub: StubLinear | undefined
afterEach(async () => {
  await booted?.close()
  await stub?.close()
  booted = stub = undefined
})

const boot = async (options: Parameters<typeof bootLinear>[0] = {}) => (booted = await bootLinear(options))
const connections = async () => (await booted!.svc.get('/v1/sources/connections')).body as SourceConnection[]

test('Linear offers a key field and says where to find it', async () => {
  const { svc } = await boot()
  expect((await svc.get('/v1/sources/providers')).body).toEqual([{
    id: 'linear',
    label: 'Linear',
    fields: [{ id: 'key', label: 'Personal API key', placeholder: 'lin_api_…', secret: true }],
    hint: 'Linear → Settings → Security & access → Personal API keys. You can connect more than one workspace.',
  }])
})

test('connecting checks the key with Linear, sends it raw, and keeps it sealed', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-linear-'))
  const { svc, linear } = await boot({ dataDir })
  const conn = await connectLinear(svc)
  expect(conn).toEqual({ id: expect.any(String), provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: expect.any(Number) })
  expect(linear.state.requests).toEqual([{ query: expect.stringMatching(/viewer \{ name organization \{ name \} \}/), variables: {}, authorization: 'lin_api_acme' }])
  expect(await connections()).toEqual([conn])

  const stored = readdirSync(dataDir).filter((file) => file.startsWith('sources.sqlite')).map((file) => readFileSync(join(dataDir, file)))
  expect(stored.length).toBeGreaterThan(0)
  for (const bytes of stored) expect(bytes.includes(Buffer.from('lin_api_acme'))).toBe(false)
})

test('connections survive a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-linear-'))
  stub = await stubLinear()
  const { svc } = await boot({ dataDir, stub })
  const conn = await connectLinear(svc)
  await booted!.close()
  await boot({ dataDir, stub })
  expect(await connections()).toEqual([conn])
  expect((await booted!.svc.post(`/v1/sources/connections/${conn.id}/test`)).body).toMatchObject({ status: 'connected' })
  expect(stub.state.requests.at(-1)!.authorization).toBe('lin_api_acme')
})

test('a key Linear turns down is refused and nothing is kept', async () => {
  const { svc } = await boot()
  const res = await svc.post('/v1/sources/connections', { provider: 'linear', fields: { key: 'lin_api_wrong' } })
  expect(res).toEqual({ status: 401, body: { error: 'needs_auth', message: 'Linear turned down this key.' } })
  expect(await connections()).toEqual([])
})

test("an application's token, which has no viewer, is refused", async () => {
  const { svc, linear } = await boot()
  linear.state.keys.set('lin_oauth_app', null)
  const res = await svc.post('/v1/sources/connections', { provider: 'linear', fields: { key: 'lin_oauth_app' } })
  expect(res.status).toBe(422)
  expect(res.body).toMatchObject({ error: 'not_personal_key' })
  expect(await connections()).toEqual([])
})

test('a connection needs a known provider and every field', async () => {
  const { svc, linear } = await boot()
  expect((await svc.post('/v1/sources/connections', { provider: 'jira', fields: { key: 'x' } })).body).toMatchObject({ error: 'unknown_provider' })
  expect((await svc.post('/v1/sources/connections', { provider: 'linear', fields: { key: '  ' } })).body).toMatchObject({ error: 'missing_field', message: 'Fill in Personal API key.' })
  expect((await svc.post('/v1/sources/connections', { provider: 'linear' })).status).toBe(400)
  expect(linear.state.requests).toEqual([])
})

test('a key Linear later turns down marks the connection, and a passing test clears it', async () => {
  const { svc, linear } = await boot()
  const conn = await connectLinear(svc)
  const events = await svc.events()
  linear.state.failNext = 401
  expect((await svc.post(`/v1/sources/connections/${conn.id}/test`)).body).toEqual({ error: 'needs_auth', message: 'Linear turned down this key.' })
  expect((await events.next((m) => m.channel === 'sources:connections')).payload).toEqual([{ ...conn, status: 'needs-auth' }])
  expect(await connections()).toEqual([{ ...conn, status: 'needs-auth' }])

  for (const status of [403, 400, 200] as const) {
    linear.state.failNext = status
    expect((await svc.post(`/v1/sources/connections/${conn.id}/test`)).body, String(status)).toEqual({ error: 'needs_auth', message: 'Linear turned down this key.' })
    expect((await connections())[0]!.status).toBe('needs-auth')
  }

  expect((await svc.post(`/v1/sources/connections/${conn.id}/test`)).body).toEqual(conn)
  expect(await connections()).toEqual([conn])
  events.close()
})

test("Linear being down is reported without marking the key", async () => {
  const { svc, linear } = await boot()
  const conn = await connectLinear(svc)
  linear.state.failNext = 500
  const res = await svc.post(`/v1/sources/connections/${conn.id}/test`)
  expect(res.status).toBe(502)
  expect(res.body).toMatchObject({ error: 'linear_unavailable' })
  expect(await connections()).toEqual([conn])
})

test('a test reads the workspace name again', async () => {
  const { svc, linear } = await boot()
  const conn = await connectLinear(svc)
  linear.state.keys.set('lin_api_acme', { name: 'Ada Lovelace', organization: { name: 'Acme Corp' } })
  expect((await svc.post(`/v1/sources/connections/${conn.id}/test`)).body).toEqual({ ...conn, label: 'Linear · Acme Corp' })
})

test('several workspaces connect side by side, and disconnecting forgets only one', async () => {
  const { svc, linear } = await boot()
  linear.state.keys.set('lin_api_globex', { name: 'Ada L', organization: { name: 'Globex' } })
  const acme = await connectLinear(svc)
  const globex = await connectLinear(svc, 'lin_api_globex')
  expect((await connections()).map((c) => c.label)).toEqual(['Linear · Acme', 'Linear · Globex'])

  expect((await svc.del(`/v1/sources/connections/${acme.id}`)).status).toBe(204)
  expect(await connections()).toEqual([globex])
  expect((await svc.del(`/v1/sources/connections/${acme.id}`)).status).toBe(404)
})

test('replacing the key keeps the connection and clears needs-auth, and a refused key changes nothing', async () => {
  const { svc, linear } = await boot()
  const conn = await connectLinear(svc)
  linear.state.keys.delete('lin_api_acme')
  await svc.post(`/v1/sources/connections/${conn.id}/test`)
  expect((await connections())[0]!.status).toBe('needs-auth')

  expect((await svc.put(`/v1/sources/connections/${conn.id}`, { fields: { key: 'lin_api_nope' } })).status).toBe(401)
  expect(await connections()).toEqual([{ ...conn, status: 'needs-auth' }])

  linear.state.keys.set('lin_api_acme2', { name: 'Ada Lovelace', organization: { name: 'Acme' } })
  expect((await svc.put(`/v1/sources/connections/${conn.id}`, { fields: { key: 'lin_api_acme2' } })).body).toEqual(conn)
  await svc.post(`/v1/sources/connections/${conn.id}/test`)
  expect(linear.state.requests.at(-1)!.authorization).toBe('lin_api_acme2')
  expect(await connections()).toEqual([conn])
})
