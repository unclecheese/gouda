import { afterAll, afterEach, beforeAll, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { startPostgres, type TestPostgres } from './postgres.ts'
import { bootWithDatabase, DEAD_URL, primaryWorktree, writeEnvFile } from './support.ts'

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

test('connecting without a URL, or to a database that is down, says why and never echoes the URL', async () => {
  svc = await bootWithDatabase()
  const { project, worktree } = await primaryWorktree(svc)
  const none = await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
  expect(none.status).toBe(409)
  expect(none.body.error).toBe('no_database')
  const down: Worktree = await createWorktree(svc, project, { name: 'down' })
  writeEnvFile(down, 'DATABASE_URL=postgres://gouda:hunter2@127.0.0.1:1/app\n')
  const refused = await svc.post(`/v1/worktrees/${down.id}/database/connect`)
  expect(refused.status).toBe(422)
  expect(refused.body.error).toBe('database_error')
  expect(JSON.stringify(refused.body)).not.toContain('hunter2')
  expect((await svc.get(`/v1/worktrees/${down.id}/database/tables`)).body.error).toBe('not_connected')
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
