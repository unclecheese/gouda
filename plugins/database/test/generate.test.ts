import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { ClaudeRequest } from '@gouda/server/claude.ts'
import type { TestService } from '@gouda/server/testkit'
import { MAX_GENERATE_PROMPT, type DatabaseSavedQuery } from '../src/contract.ts'
import { startPostgres, type TestPostgres } from './postgres.ts'
import { bootWithDatabase, primaryWorktree } from './support.ts'

const USAGE = { inputTokens: 900, cacheReadTokens: 0, outputTokens: 40, costUsd: 0.01, turns: 1 }
const PREAMBLE = 'You write PostgreSQL for a database whose schema is given below. Return ONLY a single valid PostgreSQL query.'

let pg: TestPostgres
let svc: TestService
let project: Project
let worktree: Worktree
let requests: ClaudeRequest[]
let reply: (request: ClaudeRequest) => Promise<string>
beforeAll(async () => {
  pg = await startPostgres()
})
afterAll(() => pg.close())
beforeEach(async () => {
  await pg.exec('DROP SCHEMA IF EXISTS public, billing CASCADE; CREATE SCHEMA public;')
  requests = []
  reply = async () => 'SELECT 1;'
  svc = await bootWithDatabase({ DATABASE_URL: pg.url }, undefined, {
    generate: async (request) => {
      requests.push(request)
      return { text: await reply(request), usage: USAGE }
    },
  })
  ;({ project, worktree } = await primaryWorktree(svc))
})
afterEach(() => svc.close())

const base = (id = worktree.id) => `/v1/worktrees/${id}/database`
const generate = (body: unknown, id = worktree.id) => svc.post(`${base(id)}/generate`, body)
const settings = (body: Record<string, unknown>, id = project.id) => svc.patch(`/v1/projects/${id}/database/settings`, body)
const saveQuery = async (body: Record<string, unknown>, id = worktree.id) => (await svc.post(`${base(id)}/queries`, body)).body as DatabaseSavedQuery

test('generates from the live schema, sending the trimmed description and the schema as Claude would read it', async () => {
  await pg.exec('CREATE TABLE orders (id serial PRIMARY KEY, email text NOT NULL, total numeric); CREATE SCHEMA billing; CREATE TABLE billing.invoices (number text);')
  await svc.post(`${base()}/connect`)
  reply = async () => 'SELECT email FROM orders ORDER BY id DESC LIMIT 10;'
  const res = await generate({ prompt: '  The 10 most recent orders\n' })
  expect(res).toEqual({ status: 200, body: { sql: 'SELECT email FROM orders ORDER BY id DESC LIMIT 10;' } })
  expect(requests).toHaveLength(1)
  expect(requests[0]!.prompt).toBe('The 10 most recent orders')
  expect(requests[0]!.cwd).toBe(worktree.path)
  expect(requests[0]!.system).toContain(PREAMBLE)
  expect(requests[0]!.system).toContain('Do not wrap it in markdown code fences.')
  expect(requests[0]!.system).toContain([
    'CREATE TABLE "billing"."invoices" (',
    '  "number" text,',
    ');',
    '',
    'CREATE TABLE "public"."orders" (',
    '  "id" integer NOT NULL, -- PK',
    '  "email" text NOT NULL,',
    '  "total" numeric,',
    ');',
  ].join('\n'))
  expect(requests[0]!.system).not.toContain('Schema notes')
  expect(requests[0]!.system).not.toContain('Example queries')
})

test('code fences around the reply are stripped', async () => {
  await pg.exec('CREATE TABLE orders (id int)')
  await svc.post(`${base()}/connect`)
  reply = async () => '\n```sql\nSELECT * FROM orders;\n```\n'
  expect((await generate({ prompt: 'all orders' })).body).toEqual({ sql: 'SELECT * FROM orders;' })
  reply = async () => "SELECT '```' AS fence;"
  expect((await generate({ prompt: 'a fence' })).body).toEqual({ sql: "SELECT '```' AS fence;" })
})

test('the live schema needs a connection and at least one table', async () => {
  const unconnected = await generate({ prompt: 'all orders' })
  expect(unconnected.status).toBe(422)
  expect(unconnected.body.error).toBe('db_schema_unavailable')
  expect(unconnected.body.message).toBe('Not connected to the database.')
  await svc.post(`${base()}/connect`)
  const empty = await generate({ prompt: 'all orders' })
  expect(empty.status).toBe(422)
  expect(empty.body).toMatchObject({ error: 'db_schema_unavailable', message: 'The database has no tables.' })
  expect(requests).toEqual([])
})

test('the schema notes and the chosen saved queries go in as examples, and only from this project', async () => {
  await pg.exec('CREATE TABLE orders (id int)')
  await svc.post(`${base()}/connect`)
  await settings({ schemaNotes: '  orders.status: 0 pending, 1 paid  ' })
  const paid = await saveQuery({ name: 'Recent paid orders', notes: 'Last 7 days\nExcludes refunds', sql: 'SELECT * FROM orders WHERE status = 1' })
  const plain = await saveQuery({ name: 'Plain', notes: '', sql: 'SELECT id FROM orders' })
  await saveQuery({ name: 'Not chosen', notes: '', sql: 'SELECT 42' })
  const { worktree: elsewhere } = await primaryWorktree(svc)
  const foreign = await saveQuery({ name: 'Foreign', notes: '', sql: 'SELECT secret FROM elsewhere' }, elsewhere.id)

  const res = await generate({ prompt: 'paid orders', queryIds: [plain.id, foreign.id, 'nope', paid.id] })
  expect(res.status).toBe(200)
  const { system } = requests[0]!
  expect(system).toContain('Schema notes:\n\norders.status: 0 pending, 1 paid')
  expect(system).toContain([
    'Example queries, hand-written and known to be correct for this database:',
    '',
    '-- Plain',
    'SELECT id FROM orders',
    '',
    '-- Recent paid orders',
    '-- Last 7 days',
    '-- Excludes refunds',
    'SELECT * FROM orders WHERE status = 1',
  ].join('\n'))
  expect(system).not.toContain('Not chosen')
  expect(system).not.toContain('Foreign')
})

test('the description and examples are checked, and refused rather than cut short', async () => {
  const refused = async (body: unknown, code: string) => {
    const res = await generate(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe(code)
  }
  await refused({}, 'invalid_prompt')
  await refused({ prompt: '   ' }, 'invalid_prompt')
  await refused({ prompt: 'x'.repeat(MAX_GENERATE_PROMPT + 1) }, 'too_long')
  await refused({ prompt: 'orders', queryIds: 'q1' }, 'invalid_examples')
  await refused({ prompt: 'orders', queryIds: [1] }, 'invalid_examples')
  await refused({ prompt: 'orders', queryIds: Array.from({ length: 11 }, (_, i) => `q${i}`) }, 'too_many_examples')
  expect(requests).toEqual([])
  expect((await generate({ prompt: 'orders' }, 'nope')).status).toBe(404)
})

test('a script schema source runs in the worktree, without a connection, and has its colours stripped', async () => {
  writeFileSync(join(worktree.path, 'schema.sql'), 'CREATE TABLE widgets (id int);\n')
  await settings({ schemaSource: 'script', schemaScript: `printf '\\033[32m'; cat schema.sql; printf '\\033[0m\\n'` })
  expect((await generate({ prompt: 'widgets' })).status).toBe(200)
  expect(requests[0]!.system).toContain('Database schema:\n\nCREATE TABLE widgets (id int);')
  expect(requests[0]!.system).not.toContain('\x1b')
})

test('a script that fails or prints nothing makes the schema unavailable', async () => {
  await settings({ schemaSource: 'script', schemaScript: 'echo oops >&2; exit 3' })
  expect((await generate({ prompt: 'widgets' })).body).toEqual({ error: 'db_schema_unavailable', message: 'The schema script exited with status 3.' })
  await settings({ schemaScript: 'true' })
  expect((await generate({ prompt: 'widgets' })).body).toEqual({ error: 'db_schema_unavailable', message: 'The schema script printed nothing.' })
  await settings({ schemaScript: '  ' })
  expect((await generate({ prompt: 'widgets' })).body).toEqual({ error: 'db_schema_unavailable', message: 'Set a schema script in Project settings.' })
  expect(requests).toEqual([])
})

test('a file schema source reads the file inside the worktree, and refuses one outside it', async () => {
  mkdirSync(join(worktree.path, 'db'))
  writeFileSync(join(worktree.path, 'db', 'schema.sql'), '\nCREATE TABLE gadgets (id int);\n')
  await settings({ schemaSource: 'file', schemaFile: 'db/schema.sql' })
  expect((await generate({ prompt: 'gadgets' })).status).toBe(200)
  expect(requests[0]!.system).toContain('Database schema:\n\nCREATE TABLE gadgets (id int);')

  const unavailable = async (schemaFile: string, message: string) => {
    await settings({ schemaFile })
    expect((await generate({ prompt: 'gadgets' })).body).toEqual({ error: 'db_schema_unavailable', message })
  }
  await unavailable('../outside.sql', "The schema file isn't inside the worktree.")
  await unavailable(join(worktree.path, 'db', 'schema.sql'), "The schema file isn't inside the worktree.")
  await unavailable('db/missing.sql', "Couldn't read the schema file db/missing.sql.")
  writeFileSync(join(worktree.path, 'db', 'empty.sql'), '  \n')
  await unavailable('db/empty.sql', 'The schema file is empty.')
  await unavailable('', 'Set a schema file in Project settings.')
  expect(requests).toHaveLength(1)
})

test('the schema is capped at 80,000 characters, and the notes and examples at 16,000', async () => {
  writeFileSync(join(worktree.path, 'schema.sql'), `${'s'.repeat(80_000)}TAIL`)
  await settings({ schemaSource: 'file', schemaFile: 'schema.sql', schemaNotes: 'n'.repeat(8000) })
  const query = await saveQuery({ name: 'Long', notes: '', sql: `SELECT '${'e'.repeat(9000)}' AS dropped_tail` })
  expect((await generate({ prompt: 'anything', queryIds: [query.id] })).status).toBe(200)
  const { system } = requests[0]!
  expect(system).toContain(`${'s'.repeat(80_000)}\n-- (schema truncated)`)
  expect(system).not.toContain('TAIL')
  expect(system).not.toContain('dropped_tail')
  const context = system.slice(system.indexOf('Schema notes:'))
  expect(context.length).toBe(16_000)
})

test("Claude's failures come back as the reason, and an empty reply is refused", async () => {
  await settings({ schemaSource: 'script', schemaScript: 'echo "CREATE TABLE t (id int);"' })
  reply = async () => {
    throw new Error("The Claude CLI at /nowhere/claude wasn't found. Check the path in Settings.")
  }
  expect((await generate({ prompt: 'rows' })).body).toEqual({
    error: 'generate_failed',
    message: "The Claude CLI at /nowhere/claude wasn't found. Check the path in Settings.",
  })
  reply = async () => '```sql\n\n```'
  const empty = await generate({ prompt: 'rows' })
  expect(empty.status).toBe(502)
  expect(empty.body).toEqual({ error: 'generate_failed', message: "Claude didn't return any SQL." })
})
