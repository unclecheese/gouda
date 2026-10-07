import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import type { DatabaseColumn, DatabaseRows, DatabaseTable } from '../src/contract.ts'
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
  await pg.exec('DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS billing CASCADE; CREATE SCHEMA public;')
  svc = await bootWithDatabase({ DATABASE_URL: pg.url })
  ;({ worktree } = await primaryWorktree(svc))
})
afterEach(() => svc.close())

const base = () => `/v1/worktrees/${worktree.id}/database`
const connect = () => svc.post(`${base()}/connect`)

test('tables lists base tables in every user schema, and nothing before connecting', async () => {
  await pg.exec(`
    CREATE TABLE users (id serial PRIMARY KEY);
    CREATE TABLE accounts (id serial PRIMARY KEY);
    CREATE SCHEMA billing;
    CREATE TABLE billing.invoices (id serial PRIMARY KEY);
    CREATE VIEW active_users AS SELECT * FROM users;
  `)
  expect((await svc.get(`${base()}/tables`)).status).toBe(409)
  await connect()
  expect((await svc.get(`${base()}/tables`)).body).toEqual([
    { schema: 'billing', name: 'invoices' },
    { schema: 'public', name: 'accounts' },
    { schema: 'public', name: 'users' },
  ] satisfies DatabaseTable[])
})

test('the table list is cached per connection, and a reconnect reads it again', async () => {
  await pg.exec('CREATE TABLE users (id serial PRIMARY KEY);')
  await connect()
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(1)
  await pg.exec('CREATE TABLE orders (id serial PRIMARY KEY);')
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(1)
  await connect()
  expect((await svc.get(`${base()}/tables`)).body).toHaveLength(2)
})

test('columns come in table order with their type, nullability and primary key', async () => {
  await pg.exec(`
    CREATE TABLE memberships (
      org_id integer NOT NULL,
      user_id integer NOT NULL,
      role text,
      PRIMARY KEY (org_id, user_id)
    );
  `)
  await connect()
  expect((await svc.get(`${base()}/columns?schema=public&name=memberships`)).body).toEqual([
    { name: 'org_id', dataType: 'integer', nullable: false, primaryKey: true },
    { name: 'user_id', dataType: 'integer', nullable: false, primaryKey: true },
    { name: 'role', dataType: 'text', nullable: true, primaryKey: false },
  ] satisfies DatabaseColumn[])
  const unknown = await svc.get(`${base()}/columns?schema=public&name=nope`)
  expect(unknown.status).toBe(404)
  expect((await svc.get(`${base()}/columns?schema=public`)).status).toBe(400)
})

test('rows come back by primary key with cells as text and NULL kept distinct', async () => {
  await pg.exec(`
    CREATE TABLE events (
      id integer PRIMARY KEY,
      name text,
      at timestamptz,
      payload jsonb,
      tags text[],
      done boolean,
      amount numeric
    );
    INSERT INTO events VALUES
      (2, 'NULL', NULL, NULL, NULL, false, 1.50),
      (1, 'signup', '2026-01-02T03:04:05Z', '{"plan":"pro"}', '{a,b}', true, 10);
  `)
  await connect()
  expect((await svc.get(`${base()}/rows?schema=public&name=events`)).body).toEqual({
    columns: ['id', 'name', 'at', 'payload', 'tags', 'done', 'amount'],
    rows: [
      ['1', 'signup', '2026-01-02T03:04:05.000Z', '{"plan":"pro"}', '["a","b"]', 'true', '10'],
      ['2', 'NULL', null, null, null, 'false', '1.50'],
    ],
    total: 2,
  } satisfies DatabaseRows)
})

test('rows are capped at 500, with the total and an offset for the rest', async () => {
  await pg.exec(`
    CREATE TABLE numbers (n integer PRIMARY KEY);
    INSERT INTO numbers SELECT generate_series(1, 620);
  `)
  await connect()
  const first = (await svc.get(`${base()}/rows?schema=public&name=numbers`)).body as DatabaseRows
  expect(first.rows).toHaveLength(500)
  expect(first.total).toBe(620)
  expect(first.rows[0]).toEqual(['1'])
  const rest = (await svc.get(`${base()}/rows?schema=public&name=numbers&offset=500`)).body as DatabaseRows
  expect(rest.rows.map((r) => r[0])).toEqual(Array.from({ length: 120 }, (_, i) => String(501 + i)))
})

test('rows quote odd identifiers and refuse tables the catalog does not know', async () => {
  await pg.exec(`
    CREATE SCHEMA billing;
    CREATE TABLE billing."Line ""items""" (id integer PRIMARY KEY, "Amount" integer);
    INSERT INTO billing."Line ""items""" VALUES (1, 5);
  `)
  await connect()
  const name = encodeURIComponent('Line "items"')
  expect((await svc.get(`${base()}/rows?schema=billing&name=${name}`)).body).toMatchObject({ columns: ['id', 'Amount'], rows: [['1', '5']], total: 1 })
  const injected = encodeURIComponent('x"; DROP TABLE billing."Line ""items""";--')
  expect((await svc.get(`${base()}/rows?schema=billing&name=${injected}`)).status).toBe(404)
})
