import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import type { DatabaseRows } from '../src/contract.ts'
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
  await pg.exec(`
    DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS billing CASCADE; CREATE SCHEMA public;
    CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL, nickname text, plan text NOT NULL DEFAULT 'free');
    INSERT INTO users (email, nickname) VALUES ('ada@example.com', 'ada'), ('bob@example.com', NULL);
    CREATE TABLE memberships (org_id integer, user_id integer, role text, PRIMARY KEY (org_id, user_id));
    INSERT INTO memberships VALUES (1, 1, 'owner'), (1, 2, 'member');
    CREATE TABLE logs (line text);
    INSERT INTO logs VALUES ('hello');
  `)
  svc = await bootWithDatabase({ DATABASE_URL: pg.url })
  ;({ worktree } = await primaryWorktree(svc))
  await svc.post(`${base()}/connect`)
})
afterEach(() => svc.close())

const base = () => `/v1/worktrees/${worktree.id}/database`
const rows = async (name: string) => ((await svc.get(`${base()}/rows?schema=public&name=${name}`)).body as DatabaseRows).rows

test('update sets one column on the row its primary key names', async () => {
  const res = await svc.post(`${base()}/update`, { schema: 'public', name: 'users', column: 'nickname', value: 'bobby', key: { id: '2' } })
  expect(res.status).toBe(200)
  expect(res.body).toEqual({ rowCount: 1 })
  expect(await rows('users')).toEqual([
    ['1', 'ada@example.com', 'ada', 'free'],
    ['2', 'bob@example.com', 'bobby', 'free'],
  ])
})

test('update can set NULL, and keys a composite primary key on every column', async () => {
  await svc.post(`${base()}/update`, { schema: 'public', name: 'users', column: 'nickname', value: null, key: { id: '1' } })
  await svc.post(`${base()}/update`, { schema: 'public', name: 'memberships', column: 'role', value: 'admin', key: { org_id: '1', user_id: '2' } })
  expect((await rows('users'))[0]).toEqual(['1', 'ada@example.com', null, 'free'])
  expect(await rows('memberships')).toEqual([['1', '1', 'owner'], ['1', '2', 'admin']])
})

test('values are parameters, never SQL', async () => {
  const value = "x'); DROP TABLE users; --"
  await svc.post(`${base()}/update`, { schema: 'public', name: 'users', column: 'nickname', value, key: { id: '1' } })
  await svc.post(`${base()}/insert`, { schema: 'public', name: 'users', values: { email: value } })
  expect((await rows('users')).map((r) => [r[1], r[2]])).toEqual([
    ['ada@example.com', value],
    ['bob@example.com', null],
    [value, null],
  ])
})

test('insert sends only the given columns, so the rest take their defaults', async () => {
  const res = await svc.post(`${base()}/insert`, { schema: 'public', name: 'users', values: { email: 'cy@example.com', nickname: null } })
  expect(res.status).toBe(200)
  expect(res.body).toEqual({ rowCount: 1 })
  expect((await rows('users'))[2]).toEqual(['3', 'cy@example.com', null, 'free'])
})

test('insert with no values adds a row of defaults', async () => {
  await pg.exec('CREATE TABLE tickets (id serial PRIMARY KEY, opened_at timestamptz DEFAULT now());')
  await svc.post(`${base()}/connect`)
  expect((await svc.post(`${base()}/insert`, { schema: 'public', name: 'tickets', values: {} })).body).toEqual({ rowCount: 1 })
  expect((await rows('tickets'))[0]![0]).toBe('1')
})

test('delete removes the row its primary key names', async () => {
  const res = await svc.post(`${base()}/delete`, { schema: 'public', name: 'memberships', key: { org_id: '1', user_id: '1' } })
  expect(res.body).toEqual({ rowCount: 1 })
  expect(await rows('memberships')).toEqual([['1', '2', 'member']])
})

test('a row that is no longer there is a 404, and nothing changes', async () => {
  const update = await svc.post(`${base()}/update`, { schema: 'public', name: 'users', column: 'nickname', value: 'x', key: { id: '99' } })
  expect(update.status).toBe(404)
  expect(update.body).toMatchObject({ error: 'row_not_found' })
  expect((await svc.post(`${base()}/delete`, { schema: 'public', name: 'users', key: { id: '99' } })).status).toBe(404)
  expect(await rows('users')).toHaveLength(2)
})

test('a table without a primary key refuses every edit', async () => {
  for (const [route, body] of [
    ['update', { column: 'line', value: 'bye', key: { line: 'hello' } }],
    ['insert', { values: { line: 'bye' } }],
    ['delete', { key: { line: 'hello' } }],
  ] as const) {
    const res = await svc.post(`${base()}/${route}`, { schema: 'public', name: 'logs', ...body })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: 'no_primary_key' })
  }
  expect(await rows('logs')).toEqual([['hello']])
})

test('the key must name exactly the primary key columns, each with a value', async () => {
  for (const key of [{}, { org_id: '1' }, { org_id: '1', user_id: '1', role: 'owner' }, { org_id: '1', user_id: null }, { org_id: 1, user_id: 1 }]) {
    const update = await svc.post(`${base()}/update`, { schema: 'public', name: 'memberships', column: 'role', value: 'x', key })
    expect(update.status).toBe(400)
    expect((await svc.post(`${base()}/delete`, { schema: 'public', name: 'memberships', key })).status).toBe(400)
  }
  expect(await rows('memberships')).toEqual([['1', '1', 'owner'], ['1', '2', 'member']])
})

test('tables and columns are checked against the catalog', async () => {
  const unknownTable = await svc.post(`${base()}/update`, { schema: 'public', name: 'users"; DROP TABLE users; --', column: 'email', value: 'x', key: { id: '1' } })
  expect(unknownTable.status).toBe(404)
  const unknownColumn = await svc.post(`${base()}/update`, { schema: 'public', name: 'users', column: 'email" = NULL; --', value: 'x', key: { id: '1' } })
  expect(unknownColumn.status).toBe(400)
  expect(unknownColumn.body).toMatchObject({ error: 'unknown_column' })
  expect((await svc.post(`${base()}/insert`, { schema: 'public', name: 'users', values: { email: 'x', nope: 'y' } })).status).toBe(400)
  expect(await rows('users')).toHaveLength(2)
})

test('odd identifiers are quoted', async () => {
  await pg.exec(`
    CREATE SCHEMA billing;
    CREATE TABLE billing."Line ""items""" ("Id" integer PRIMARY KEY, "Amount" integer);
    INSERT INTO billing."Line ""items""" VALUES (1, 5);
  `)
  await svc.post(`${base()}/connect`)
  const table = { schema: 'billing', name: 'Line "items"' }
  await svc.post(`${base()}/update`, { ...table, column: 'Amount', value: '7', key: { Id: '1' } })
  await svc.post(`${base()}/insert`, { ...table, values: { Id: '2', Amount: '9' } })
  await svc.post(`${base()}/delete`, { ...table, key: { Id: '1' } })
  const page = await svc.get(`${base()}/rows?schema=billing&name=${encodeURIComponent(table.name)}`)
  expect((page.body as DatabaseRows).rows).toEqual([['2', '9']])
})

test("Postgres's refusals come back as 422s with its message", async () => {
  const res = await svc.post(`${base()}/update`, { schema: 'public', name: 'users', column: 'id', value: 'abc', key: { id: '1' } })
  expect(res.status).toBe(422)
  expect(res.body).toMatchObject({ error: 'database_error', message: expect.stringContaining('invalid input syntax for type integer') })
  const notNull = await svc.post(`${base()}/update`, { schema: 'public', name: 'users', column: 'email', value: null, key: { id: '1' } })
  expect(notNull.status).toBe(422)
})

test('malformed bodies are 400s, and edits need a connection', async () => {
  expect((await svc.post(`${base()}/update`, { schema: 'public', name: 'users', column: 'nickname', value: 3, key: { id: '1' } })).status).toBe(400)
  expect((await svc.post(`${base()}/update`, { schema: 'public', name: 'users', value: 'x', key: { id: '1' } })).status).toBe(400)
  expect((await svc.post(`${base()}/insert`, { schema: 'public', name: 'users', values: { email: 5 } })).status).toBe(400)
  expect((await svc.post(`${base()}/insert`, { schema: 'public', values: {} })).status).toBe(400)
  await svc.post(`${base()}/disconnect`)
  expect((await svc.post(`${base()}/delete`, { schema: 'public', name: 'users', key: { id: '1' } })).status).toBe(409)
})
