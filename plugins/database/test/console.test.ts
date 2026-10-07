import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { MAX_SCRATCH_BYTES, type DatabaseQueryResult, type DatabaseScratch } from '../src/contract.ts'
import { startPostgres, type TestPostgres } from './postgres.ts'
import { bootWithDatabase, primaryWorktree } from './support.ts'

let pg: TestPostgres
let svc: TestService
let worktree: Worktree
beforeAll(async () => {
  pg = await startPostgres()
})
afterAll(() => pg.close())
beforeEach(async () => {
  await pg.exec('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;')
  svc = await bootWithDatabase({ DATABASE_URL: pg.url })
  ;({ worktree } = await primaryWorktree(svc))
})
afterEach(() => svc.close())

const base = (id = worktree.id) => `/v1/worktrees/${id}/database`
const query = async (sql: string) => {
  const res = await svc.post(`${base()}/query`, { sql })
  if (res.status !== 200) throw new Error(`${res.status} ${JSON.stringify(res.body)}`)
  return res.body as DatabaseQueryResult
}

test('the scratch query starts empty and is kept per worktree', async () => {
  const { project } = await primaryWorktree(svc)
  const other = await createWorktree(svc, project, { name: 'other' })
  expect((await svc.get(`${base()}/scratch`)).body).toEqual({ sql: '' } satisfies DatabaseScratch)
  expect((await svc.put(`${base()}/scratch`, { sql: 'SELECT 1;' })).status).toBe(200)
  expect((await svc.put(`${base(other.id)}/scratch`, { sql: 'SELECT 2;' })).status).toBe(200)
  expect((await svc.put(`${base()}/scratch`, { sql: 'SELECT 3;' })).status).toBe(200)
  expect((await svc.get(`${base()}/scratch`)).body).toEqual({ sql: 'SELECT 3;' })
  expect((await svc.get(`${base(other.id)}/scratch`)).body).toEqual({ sql: 'SELECT 2;' })
})

test('the scratch query survives a restart', async () => {
  await svc.close()
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-database-'))
  svc = await bootWithDatabase({ DATABASE_URL: pg.url }, dataDir)
  ;({ worktree } = await primaryWorktree(svc))
  await svc.put(`${base()}/scratch`, { sql: 'SELECT now();' })
  await svc.close()
  svc = await bootWithDatabase({ DATABASE_URL: pg.url }, dataDir)
  expect((await svc.get(`${base()}/scratch`)).body).toEqual({ sql: 'SELECT now();' })
})

test('a scratch query over 2 MiB is refused whole, keeping the saved one', async () => {
  await svc.put(`${base()}/scratch`, { sql: 'SELECT 1;' })
  const atCap = 'é'.repeat(MAX_SCRATCH_BYTES / 2)
  expect((await svc.put(`${base()}/scratch`, { sql: atCap })).status).toBe(200)
  const over = await svc.put(`${base()}/scratch`, { sql: `${atCap}x` })
  expect(over.status).toBe(413)
  expect(over.body.error).toBe('scratch_too_large')
  expect(((await svc.get(`${base()}/scratch`)).body as DatabaseScratch).sql).toBe(atCap)
  expect((await svc.put(`${base()}/scratch`, { sql: 42 })).status).toBe(400)
})

test('deleting a worktree drops its scratch query', async () => {
  const { project } = await primaryWorktree(svc)
  const doomed = await createWorktree(svc, project, { name: 'doomed' })
  await svc.put(`${base()}/scratch`, { sql: 'SELECT 1;' })
  await svc.put(`${base(doomed.id)}/scratch`, { sql: 'SELECT 2;' })
  await svc.post(`/v1/worktrees/${doomed.id}/archive`, { force: true })
  expect((await svc.del(`/v1/worktrees/${doomed.id}`)).status).toBe(204)
  const sqlite = new DatabaseSync(join(svc.dataDir, 'database.sqlite'))
  expect(sqlite.prepare('SELECT worktree_id FROM scratch').all().map((row) => row.worktree_id)).toEqual([worktree.id])
  sqlite.close()
})

test('a query runs as written, writes included, and reports its command, rows and time', async () => {
  await pg.exec("CREATE TABLE users (id integer PRIMARY KEY, email text, nickname text); INSERT INTO users VALUES (1, 'ada@example.com', NULL), (2, 'bob@example.com', 'b'), (3, 'cy@example.com', 'c');")
  await svc.post(`${base()}/connect`)
  const update = await query("UPDATE users SET nickname = 'x' WHERE id > 0")
  expect(update).toMatchObject({ command: 'UPDATE', rowCount: 3, columns: [], rows: [] })
  expect(update.ms).toBeGreaterThanOrEqual(0)
  const select = await query('SELECT id, nickname FROM users WHERE id < 3 ORDER BY id')
  expect(select).toMatchObject({ command: 'SELECT', rowCount: 2, columns: ['id', 'nickname'], rows: [['1', 'x'], ['2', 'x']] })
  expect(Number.isInteger(select.ms)).toBe(true)
  expect((await query("SELECT NULL AS a, 'NULL' AS b")).rows).toEqual([[null, 'NULL']])
})

test('a query runs under the 15s statement timeout and returns at most 500 rows, saying there were more', async () => {
  await svc.post(`${base()}/connect`)
  expect((await query("SELECT current_setting('statement_timeout') AS t")).rows).toEqual([['15s']])
  const many = await query('SELECT generate_series(1, 620) AS n')
  expect(many.rows).toHaveLength(500)
  expect(many).toMatchObject({ truncated: true, rowCount: null })
  expect(await query('SELECT generate_series(1, 500) AS n')).toMatchObject({ truncated: false, rowCount: 500 })
})

test('a query that fails says why, and one needs a connection and some SQL', async () => {
  expect((await svc.post(`${base()}/query`, { sql: 'SELECT 1' })).body.error).toBe('not_connected')
  await svc.post(`${base()}/connect`)
  const failed = await svc.post(`${base()}/query`, { sql: 'SELECT * FROM nowhere' })
  expect(failed.status).toBe(422)
  expect(failed.body.message).toMatch(/relation "nowhere" does not exist/)
  expect((await svc.post(`${base()}/query`, { sql: '  ' })).status).toBe(400)
  expect((await svc.post(`${base()}/query`, {})).status).toBe(400)
})

test('a statement other than SELECT, INSERT, UPDATE or DELETE refreshes the catalog and says the schema changed', async () => {
  await pg.exec('CREATE TABLE users (id serial PRIMARY KEY);')
  await svc.post(`${base()}/connect`)
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(1)
  const events = await svc.events()

  await pg.exec('CREATE TABLE behind_its_back (id serial PRIMARY KEY);')
  await query('INSERT INTO users DEFAULT VALUES')
  await query('DELETE FROM users')
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(1)

  await query('CREATE TABLE orders (id serial PRIMARY KEY)')
  expect((await events.next((m) => m.channel === 'database:schema-changed')).payload).toEqual({ worktreeId: worktree.id })
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(3)

  await query('CREATE TABLE invoices (id serial PRIMARY KEY); SELECT 1')
  expect((await events.next((m) => m.channel === 'database:schema-changed')).payload).toEqual({ worktreeId: worktree.id })
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(4)
  events.close()
})

test('CREATE TABLE … AS and SELECT … INTO report SELECT, but still refresh the catalog and say the schema changed', async () => {
  await pg.exec("CREATE TABLE users (id serial PRIMARY KEY, email text); INSERT INTO users (email) VALUES ('ada@example.com');")
  await svc.post(`${base()}/connect`)
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(1)
  const events = await svc.events()

  expect((await query('/* copy */ CREATE TABLE emails AS SELECT email FROM users')).command).toBe('SELECT')
  expect((await events.next((m) => m.channel === 'database:schema-changed')).payload).toEqual({ worktreeId: worktree.id })
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(2)

  expect((await query("SELECT id, '-- not a comment' AS note\n-- INTO is in this comment only\nINTO ids FROM users")).command).toBe('SELECT')
  expect((await events.next((m) => m.channel === 'database:schema-changed')).payload).toEqual({ worktreeId: worktree.id })
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(3)
  events.close()
})
