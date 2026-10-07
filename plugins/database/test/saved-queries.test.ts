import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { MAX_QUERY_NAME, MAX_QUERY_NOTES, MAX_QUERY_SQL, type DatabaseSavedQuery } from '../src/contract.ts'
import { bootWithDatabase, primaryWorktree } from './support.ts'

let svc: TestService
let project: Project
let worktree: Worktree
beforeEach(async () => {
  svc = await bootWithDatabase()
  ;({ project, worktree } = await primaryWorktree(svc))
})
afterEach(() => svc.close())

const queries = (id = worktree.id) => `/v1/worktrees/${id}/database/queries`
const list = async (id = worktree.id) => (await svc.get(queries(id))).body as DatabaseSavedQuery[]
const save = async (body: Record<string, unknown>, id = worktree.id) => {
  const res = await svc.post(queries(id), body)
  if (res.status !== 200) throw new Error(`${res.status} ${JSON.stringify(res.body)}`)
  return res.body as DatabaseSavedQuery
}

test('saved queries start empty, come back by name, and need no connection', async () => {
  expect(await list()).toEqual([])
  const saved = await save({ name: '  Recent paid orders ', notes: 'Last 7 days', sql: '  SELECT * FROM orders WHERE paid;\n' })
  expect(saved).toMatchObject({ name: 'Recent paid orders', notes: 'Last 7 days', sql: 'SELECT * FROM orders WHERE paid;' })
  expect(saved.id).toEqual(expect.any(String))
  expect(saved.createdAt).toBe(saved.updatedAt)
  await save({ name: 'active users', notes: '', sql: 'SELECT * FROM users' })
  expect((await list()).map((q) => q.name)).toEqual(['active users', 'Recent paid orders'])
})

test('saving under a name that exists overwrites it in place', async () => {
  const first = await save({ name: 'Orders', notes: 'old', sql: 'SELECT 1' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const second = await save({ name: 'Orders', notes: 'new', sql: 'SELECT 2' })
  expect(second).toMatchObject({ id: first.id, notes: 'new', sql: 'SELECT 2', createdAt: first.createdAt })
  expect(second.updatedAt).toBeGreaterThan(first.updatedAt)
  expect(await list()).toEqual([second])
})

test('saved queries belong to the project, so every worktree in it shares them and other projects never see them', async () => {
  const sibling = await createWorktree(svc, project, { name: 'sibling' })
  const { worktree: elsewhere } = await primaryWorktree(svc)
  const saved = await save({ name: 'Orders', notes: '', sql: 'SELECT 1' }, sibling.id)
  expect(await list()).toEqual([saved])
  expect(await list(elsewhere.id)).toEqual([])
  await save({ name: 'Orders', notes: '', sql: 'SELECT 2' }, elsewhere.id)
  expect((await list()).map((q) => q.sql)).toEqual(['SELECT 1'])

  const foreign = await svc.del(`${queries(elsewhere.id)}/${saved.id}`)
  expect(foreign.status).toBe(404)
  expect(await list()).toEqual([saved])
  expect((await svc.get(queries('nope'))).status).toBe(404)
})

test('deleting a saved query removes it, and deleting it again is a 404', async () => {
  const doomed = await save({ name: 'Doomed', notes: '', sql: 'SELECT 1' })
  const kept = await save({ name: 'Kept', notes: '', sql: 'SELECT 2' })
  expect((await svc.del(`${queries()}/${doomed.id}`)).status).toBe(204)
  expect(await list()).toEqual([kept])
  expect((await svc.del(`${queries()}/${doomed.id}`)).status).toBe(404)
})

test('saving and deleting say the project its saved queries changed', async () => {
  const events = await svc.events()
  const saved = await save({ name: 'Orders', notes: '', sql: 'SELECT 1' })
  expect((await events.next((m) => m.channel === 'database:saved-queries-changed')).payload).toEqual({ projectId: project.id })
  await svc.del(`${queries()}/${saved.id}`)
  expect((await events.next((m) => m.channel === 'database:saved-queries-changed')).payload).toEqual({ projectId: project.id })
  events.close()
})

test('a name, notes or SQL over its cap is refused whole, as is a blank name or blank SQL', async () => {
  const refused = async (body: Record<string, unknown>) => (await svc.post(queries(), body)).body.error
  expect(await save({ name: 'n'.repeat(MAX_QUERY_NAME), notes: 'x'.repeat(MAX_QUERY_NOTES), sql: 's'.repeat(MAX_QUERY_SQL) })).toBeTruthy()
  expect(await refused({ name: 'n'.repeat(MAX_QUERY_NAME + 1), notes: '', sql: 'SELECT 1' })).toBe('too_long')
  expect(await refused({ name: 'Notes', notes: 'x'.repeat(MAX_QUERY_NOTES + 1), sql: 'SELECT 1' })).toBe('too_long')
  expect(await refused({ name: 'SQL', notes: '', sql: 's'.repeat(MAX_QUERY_SQL + 1) })).toBe('too_long')
  expect(await refused({ name: '  ', notes: '', sql: 'SELECT 1' })).toBe('invalid_query')
  expect(await refused({ name: 'Blank', notes: '', sql: ' \n' })).toBe('invalid_query')
  expect(await refused({ name: 'Wrong', notes: 3, sql: 'SELECT 1' })).toBe('invalid_query')
  expect((await list()).map((q) => q.name)).toEqual(['n'.repeat(MAX_QUERY_NAME)])
})

test('saved queries survive a restart and go when their project is removed', async () => {
  await svc.close()
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-database-'))
  svc = await bootWithDatabase({}, dataDir)
  ;({ project, worktree } = await primaryWorktree(svc))
  const { project: other, worktree: otherWorktree } = await primaryWorktree(svc)
  const saved = await save({ name: 'Orders', notes: 'n', sql: 'SELECT 1' })
  await save({ name: 'Other', notes: '', sql: 'SELECT 2' }, otherWorktree.id)
  await svc.close()
  svc = await bootWithDatabase({}, dataDir)
  expect(await list()).toEqual([saved])

  expect((await svc.del(`/v1/projects/${other.id}`)).status).toBe(204)
  const sqlite = new DatabaseSync(join(svc.dataDir, 'database.sqlite'))
  expect(sqlite.prepare('SELECT project_id FROM saved_queries').all().map((row) => row.project_id)).toEqual([project.id])
  sqlite.close()
})
