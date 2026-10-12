import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { startPostgres, type TestPostgres } from './postgres.ts'
import { bootWithDatabase, DEAD_URL, primaryWorktree, refusingPostgres, writeEnvFile } from './support.ts'

let pg: TestPostgres
let svc: TestService | undefined
beforeAll(async () => {
  pg = await startPostgres()
})
afterAll(() => pg.close())
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

test('a worktree is available when its .env has a DATABASE_URL, in any of the usual spellings', async () => {
  svc = await bootWithDatabase()
  const { project, worktree } = await primaryWorktree(svc)
  const plain = await createWorktree(svc, project, { name: 'plain' })
  const exported = await createWorktree(svc, project, { name: 'exported' })
  const quoted = await createWorktree(svc, project, { name: 'quoted' })
  const blank = await createWorktree(svc, project, { name: 'blank' })
  writeEnvFile(plain, `PORT=3000\nDATABASE_URL=${pg.url}\n`)
  writeEnvFile(exported, `export DATABASE_URL=${pg.url}`)
  writeEnvFile(quoted, `DATABASE_URL="${pg.url}"`)
  writeEnvFile(blank, 'DATABASE_URL=\nOTHER_DATABASE_URL=postgres://x/y\n')
  expect((await svc.get('/v1/database/available')).body).toEqual({
    [worktree.id]: false,
    [plain.id]: true,
    [exported.id]: true,
    [quoted.id]: true,
    [blank.id]: false,
  })
})

test('the service environment makes every live worktree available, and archived ones drop out', async () => {
  svc = await bootWithDatabase({ DATABASE_URL: pg.url })
  const { project, worktree } = await primaryWorktree(svc)
  const events = await svc.events()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  expect((await events.next((m) => m.channel === 'database:available' && Object.keys(m.payload as object).length === 2)).payload)
    .toEqual({ [worktree.id]: true, [feature.id]: true })
  await svc.post(`/v1/worktrees/${feature.id}/archive`, { force: true })
  expect((await events.next((m) => m.channel === 'database:available' && Object.keys(m.payload as object).length === 1)).payload)
    .toEqual({ [worktree.id]: true })
  expect((await svc.get('/v1/database/available')).body).toEqual({ [worktree.id]: true })
  events.close()
})

test("connecting uses the worktree's .env before the service environment", async () => {
  svc = await bootWithDatabase({ DATABASE_URL: DEAD_URL })
  const { worktree } = await primaryWorktree(svc)
  writeEnvFile(worktree, `DATABASE_URL='${pg.url}'\n`)
  const res = await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
  expect(res).toEqual({ status: 200, body: { database: 'postgres' } })
})

test('connecting falls back to the service environment', async () => {
  svc = await bootWithDatabase({ DATABASE_URL: pg.url })
  const { worktree } = await primaryWorktree(svc)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)).body).toEqual({ database: 'postgres' })
})

test('connecting without a URL says where to set one up', async () => {
  svc = await bootWithDatabase()
  const { worktree } = await primaryWorktree(svc)
  const none = await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
  expect(none.status).toBe(409)
  expect(none.body.error).toBe('no_database')
})

test('a closed port or an unknown host is unreachable, naming the host, port and source but never the password', async () => {
  svc = await bootWithDatabase()
  const { project, worktree } = await primaryWorktree(svc)
  writeEnvFile(worktree, 'DATABASE_URL=postgres://gouda:hunter2@127.0.0.1:1/app\n')
  const refused = await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
  expect(refused.status).toBe(422)
  expect(refused.body).toMatchObject({ error: 'database_unreachable', host: '127.0.0.1', port: 1, source: 'env-file' })
  expect(refused.body.detail).toContain('ECONNREFUSED')
  expect(JSON.stringify(refused.body)).not.toContain('hunter2')
  expect((await svc.get(`/v1/worktrees/${worktree.id}/database/tables`)).body.error).toBe('not_connected')

  const lost: Worktree = await createWorktree(svc, project, { name: 'lost' })
  writeEnvFile(lost, 'DATABASE_URL=postgres://gouda:hunter2@nowhere.invalid/app\n')
  const unknown = await svc.post(`/v1/worktrees/${lost.id}/database/connect`)
  expect(unknown.body).toMatchObject({ error: 'database_unreachable', host: 'nowhere.invalid', port: 5432, source: 'env-file' })
  expect(JSON.stringify(unknown.body)).not.toContain('hunter2')
})

test('a rejected password names the user and source', async () => {
  const server = await refusingPostgres('28P01', 'password authentication failed for user "app"')
  try {
    svc = await bootWithDatabase({ DATABASE_URL: `postgres://app:hunter2@127.0.0.1:${server.port}/app_dev` })
    const { worktree } = await primaryWorktree(svc)
    const refused = await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
    expect(refused.status).toBe(422)
    expect(refused.body).toMatchObject({ error: 'database_auth', user: 'app', source: 'environment', detail: 'password authentication failed for user "app"' })
    expect(JSON.stringify(refused.body)).not.toContain('hunter2')
  } finally {
    await server.close()
  }
})

test('a role the server turns away is a rejected login too', async () => {
  const server = await refusingPostgres('28000', 'no pg_hba.conf entry for host "127.0.0.1", user "app", database "app_dev"')
  try {
    svc = await bootWithDatabase({ DATABASE_URL: `postgres://app@127.0.0.1:${server.port}/app_dev` })
    const { worktree } = await primaryWorktree(svc)
    expect((await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)).body).toMatchObject({ error: 'database_auth', user: 'app', source: 'environment' })
  } finally {
    await server.close()
  }
})

test("a database the server doesn't have is missing, naming it and the source", async () => {
  const server = await refusingPostgres('3D000', 'database "app_dev" does not exist')
  try {
    svc = await bootWithDatabase()
    const { project, worktree } = await primaryWorktree(svc)
    await svc.patch(`/v1/projects/${project.id}/database/settings`, { urlCommand: `echo postgres://app:hunter2@127.0.0.1:${server.port}/app_dev` })
    const refused = await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
    expect(refused.status).toBe(422)
    expect(refused.body).toMatchObject({ error: 'database_missing', database: 'app_dev', source: 'command' })
    expect(JSON.stringify(refused.body)).not.toContain('hunter2')
  } finally {
    await server.close()
  }
})

test('a connection URL command still running is stopped when the service closes, without holding it up', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'gouda-pid-')), 'pid')
  svc = await bootWithDatabase()
  const { project, worktree } = await primaryWorktree(svc)
  await svc.patch(`/v1/projects/${project.id}/database/settings`, { urlCommand: `echo $$ > ${pidFile}; sleep 600` })
  const connecting = svc.post(`/v1/worktrees/${worktree.id}/database/connect`).catch(() => null)
  const leader = await waitFor(async () => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')))

  const started = Date.now()
  await svc.close()
  svc = undefined
  expect(Date.now() - started).toBeLessThan(5_000)
  expect(() => process.kill(-leader, 0)).toThrow()
  await connecting
})

test("a URL that won't parse, or isn't Postgres's, fails without echoing it", async () => {
  svc = await bootWithDatabase({ DATABASE_URL: 'mysql://root:hunter2@db/app' })
  const { project, worktree } = await primaryWorktree(svc)
  const environment = await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
  expect(environment.status).toBe(422)
  expect(environment.body).toMatchObject({ error: 'database_url_failed', source: 'environment' })
  expect(JSON.stringify(environment.body)).not.toContain('hunter2')

  const garbled: Worktree = await createWorktree(svc, project, { name: 'garbled' })
  writeEnvFile(garbled, 'DATABASE_URL=hunter2 is not a url\n')
  const envFile = await svc.post(`/v1/worktrees/${garbled.id}/database/connect`)
  expect(envFile.body).toMatchObject({ error: 'database_url_failed', source: 'env-file' })
  expect(JSON.stringify(envFile.body)).not.toContain('hunter2')
})

test('disconnecting or archiving a worktree closes its connection', async () => {
  svc = await bootWithDatabase({ DATABASE_URL: pg.url })
  const { project, worktree } = await primaryWorktree(svc)
  await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
  expect((await svc.get(`/v1/worktrees/${worktree.id}/database/tables`)).status).toBe(200)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/database/disconnect`)).status).toBe(200)
  expect((await svc.get(`/v1/worktrees/${worktree.id}/database/tables`)).body.error).toBe('not_connected')

  const archived = await createWorktree(svc, project, { name: 'archived' })
  await svc.post(`/v1/worktrees/${archived.id}/database/connect`)
  await svc.post(`/v1/worktrees/${archived.id}/archive`)
  expect((await svc.get(`/v1/worktrees/${archived.id}/database/tables`)).body.error).toBe('not_connected')
})
