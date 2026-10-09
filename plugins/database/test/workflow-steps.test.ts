import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowCatalog, WorkflowListing, WorkflowRunDetail } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import type { ClaudeGenerator, ClaudeRequest } from '@gouda/server/claude.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { databasePlugin } from '../src/server/plugin.ts'
import { MAX_STEP_ROWS } from '../src/server/workflow-steps.ts'
import { startPostgres, type TestPostgres } from './postgres.ts'
import { primaryWorktree, testEnv } from './support.ts'

const USAGE = { inputTokens: 900, cacheReadTokens: 0, outputTokens: 40, costUsd: 0.01, turns: 1 }

let pg: TestPostgres
let svc: TestService
let worktree: Worktree
let home: string
let requests: ClaudeRequest[]
let reply: (request: ClaudeRequest) => Promise<string>
beforeAll(async () => {
  pg = await startPostgres()
})
afterAll(() => pg.close())
beforeEach(async () => {
  await pg.exec("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; CREATE TABLE orders (id serial PRIMARY KEY, email text NOT NULL); INSERT INTO orders (email) VALUES ('a@x.io'), ('b@x.io'), ('c@x.io');")
  home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  requests = []
  reply = async () => 'SELECT 1;'
  const workflows = workflowsPlugin({ home })
  const generate: ClaudeGenerator = async (request) => {
    requests.push(request)
    return { text: await reply(request), usage: USAGE }
  }
  svc = await bootService({ plugins: [databasePlugin({ workflows, generate }), workflows], env: testEnv({ DATABASE_URL: pg.url }) })
  ;({ worktree } = await primaryWorktree(svc))
})
afterEach(async () => {
  await svc.close()
  rmSync(home, { recursive: true, force: true })
})

/** A workflow file with one step of `kind`, whose `[steps.with]` table is `withToml`. */
const workflow = (file: string, kind: string, withToml: string) => {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), `format_version = 1\nname = "${file}"\n[[steps]]\nid = "read"\nname = "Read"\nkind = "${kind}"\n[steps.with]\n${withToml}\n`)
  return `repo:${file}`
}

async function run(workflowId: string) {
  const started = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
  expect(started.status).toBe(201)
  return waitFor(async () => {
    const detail = (await svc.get(`/v1/workflow-runs/${(started.body as WorkflowRunDetail).id}`)).body as WorkflowRunDetail
    return ['done', 'failed', 'cancelled'].includes(detail.status) ? detail : null
  })
}

const emails = async () => {
  const res = await svc.post(`/v1/worktrees/${worktree.id}/database/query`, { sql: 'SELECT email FROM orders ORDER BY id' })
  return (res.body as { rows: string[][] }).rows.map((row) => row[0])
}

test('both kinds are in the catalog', async () => {
  const { kinds } = (await svc.get('/v1/workflows/catalog')).body as WorkflowCatalog
  expect(kinds.filter((kind) => kind.pluginId === 'database').map((kind) => [kind.id, kind.describe.label])).toEqual([
    ['database:query', 'Run a query'],
    ['database:generate', 'Generate and run a query'],
  ])
})

test('a query step connects by itself, reads the rows and hands them on', async () => {
  const id = workflow('emails', 'database:query', 'sql = "SELECT id, email FROM orders ORDER BY id"')
  const events = await svc.events()

  const detail = await run(id)
  expect(detail.status).toBe('done')
  expect(detail.steps[0]!.structured).toEqual({
    sql: 'SELECT id, email FROM orders ORDER BY id',
    columns: ['id', 'email'],
    rows: [['1', 'a@x.io'], ['2', 'b@x.io'], ['3', 'c@x.io']],
    rowCount: 3,
    truncated: false,
  })
  const streamed = events.received.filter((m) => m.channel === 'workflows:step-event').map((m) => (m.payload as { event: unknown }).event)
  events.close()
  expect(streamed).toEqual([{ type: 'rows', count: 3 }])
})

test('a saved query runs by its name, and a name the project lacks fails the step', async () => {
  await svc.post(`/v1/worktrees/${worktree.id}/database/queries`, { name: 'Latest order', notes: '', sql: 'SELECT email FROM orders ORDER BY id DESC LIMIT 1' })
  const saved = await run(workflow('saved', 'database:query', 'savedQuery = "Latest order"'))
  expect(saved.status).toBe('done')
  expect(saved.steps[0]!.structured).toMatchObject({ sql: 'SELECT email FROM orders ORDER BY id DESC LIMIT 1', rows: [['c@x.io']] })

  const missing = await run(workflow('missing', 'database:query', 'savedQuery = "Nope"'))
  expect(missing.status).toBe('failed')
  expect(missing.steps[0]!.error).toBe("This project has no saved query called 'Nope'.")
})

test('a query step only reads', async () => {
  for (const [file, sql, error] of [
    ['delete', 'DELETE FROM orders', /read-only transaction/],
    ['cte', 'WITH gone AS (DELETE FROM orders RETURNING id) SELECT count(*) FROM gone', /read-only transaction/],
    ['script', 'SELECT 1; DELETE FROM orders', /^A query step runs one statement\.$/],
    ['commit', 'COMMIT; DELETE FROM orders', /^A query step runs one statement\.$/],
  ] as const) {
    const detail = await run(workflow(file, 'database:query', `sql = "${sql}"`))
    expect(detail.status, sql).toBe('failed')
    expect(detail.steps[0]!.error, sql).toMatch(error)
    expect(detail.steps[0]!.structured, sql).toEqual({ sql })
  }
  expect(await emails()).toEqual(['a@x.io', 'b@x.io', 'c@x.io'])
})

test('rows past the cap are cut, and the step says so', async () => {
  await pg.exec(`INSERT INTO orders (email) SELECT 'n' || g FROM generate_series(1, ${MAX_STEP_ROWS}) g`)
  const capped = await run(workflow('two', 'database:query', 'sql = "SELECT id FROM orders ORDER BY id"\nmaxRows = 2'))
  expect(capped.steps[0]!.structured).toMatchObject({ rows: [['1'], ['2']], rowCount: MAX_STEP_ROWS + 3, truncated: true })

  const all = await run(workflow('all', 'database:query', 'sql = "SELECT id FROM orders ORDER BY id"'))
  expect((all.steps[0]!.structured as { rows: unknown[] }).rows).toHaveLength(MAX_STEP_ROWS)
  expect(all.steps[0]!.structured).toMatchObject({ truncated: true })
})

test('the query step needs exactly one of a saved query and SQL, and a row cap in range', async () => {
  workflow('both', 'database:query', 'sql = "SELECT 1"\nsavedQuery = "Latest"')
  workflow('neither', 'database:query', 'maxRows = 10')
  workflow('huge', 'database:query', `sql = "SELECT 1"\nmaxRows = ${MAX_STEP_ROWS + 1}`)
  workflow('vague', 'database:generate', 'maxRows = 10')

  const { errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(errors.map((e) => [e.id, e.message])).toEqual([
    ['repo:both', "step 'Read' sets both a saved query and SQL; keep one"],
    ['repo:huge', `step 'Read' row cap must be between 1 and ${MAX_STEP_ROWS}`],
    ['repo:neither', "step 'Read' needs either a saved query or SQL"],
    ['repo:vague', "step 'Read' needs prompt"],
  ])
})

test('a generate step has Claude write the SQL from the schema, then runs it', async () => {
  reply = async () => '```sql\nSELECT email FROM orders WHERE id = 2\n```'
  const events = await svc.events()

  const detail = await run(workflow('gen', 'database:generate', 'prompt = "the second order’s email"'))
  expect(detail.status).toBe('done')
  expect(detail.steps[0]!.structured).toEqual({ sql: 'SELECT email FROM orders WHERE id = 2', columns: ['email'], rows: [['b@x.io']], rowCount: 1, truncated: false })
  expect(requests).toHaveLength(1)
  expect(requests[0]!.prompt).toBe('the second order’s email')
  expect(requests[0]!.cwd).toBe(worktree.path)
  expect(requests[0]!.system).toContain('CREATE TABLE "public"."orders" (')
  const streamed = events.received.filter((m) => m.channel === 'workflows:step-event').map((m) => (m.payload as { event: unknown }).event)
  events.close()
  expect(streamed).toEqual([{ type: 'progress', text: 'Writing the SQL' }, { type: 'rows', count: 1 }])
})

test('generated SQL that writes fails the step with the SQL attached, and changes nothing', async () => {
  reply = async () => 'DELETE FROM orders'
  const detail = await run(workflow('gen', 'database:generate', 'prompt = "clear the orders"'))
  expect(detail.status).toBe('failed')
  expect(detail.steps[0]!.error).toMatch(/read-only/)
  expect(detail.steps[0]!.structured).toEqual({ sql: 'DELETE FROM orders' })
  expect(await emails()).toEqual(['a@x.io', 'b@x.io', 'c@x.io'])
})

test('Claude failing to answer fails the step', async () => {
  reply = async () => {
    throw new Error('Claude took too long to answer.')
  }
  const failed = await run(workflow('gen', 'database:generate', 'prompt = "anything"'))
  expect(failed.steps[0]!.error).toBe("Claude couldn't write the SQL: Claude took too long to answer.")

  reply = async () => '``` ```'
  const empty = await run(workflow('empty', 'database:generate', 'prompt = "anything"'))
  expect(empty.steps[0]!.error).toBe("Claude didn't return any SQL.")
})

test('a query step whose plugin never started says so', async () => {
  await svc.close()
  const workflows = workflowsPlugin({ home })
  databasePlugin({ workflows })
  svc = await bootService({ plugins: [workflows], env: testEnv({ DATABASE_URL: pg.url }) })
  ;({ worktree } = await primaryWorktree(svc))

  const detail = await run(workflow('early', 'database:query', 'sql = "SELECT 1"'))
  expect(detail.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'The database plugin has not started.']])
})
