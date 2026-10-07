import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import { MAX_COMPLETIONS, MAX_SCRATCH_BYTES, type DatabaseCompletions } from '../src/contract.ts'
import { completeSql, resolveQualifier, textBeforeCursor } from '../src/server/completions.ts'
import type { CatalogTable } from '../src/server/engine.ts'
import { startPostgres, type TestPostgres } from './postgres.ts'
import { bootWithDatabase, primaryWorktree } from './support.ts'

const column = (name: string, dataType: string) => ({ name, dataType, nullable: true, primaryKey: false })

const TABLES: CatalogTable[] = [
  { schema: 'public', name: 'orders', columns: [column('id', 'uuid'), column('total', 'numeric')] },
  { schema: 'public', name: 'users', columns: [column('id', 'uuid'), column('email', 'text')] },
  { schema: 'billing', name: 'invoices', columns: [column('number', 'text')] },
]

const labels = (text: string, column: number, line = 1) => completeSql(text, { line, column }, TABLES).map((item) => item.label)

describe('textBeforeCursor', () => {
  it('takes the current line up to the cursor, and clamps a position past the end', () => {
    expect(textBeforeCursor('SELECT *\nFROM orders', { line: 2, column: 6 })).toBe('FROM ')
    expect(textBeforeCursor('SELECT', { line: 99, column: 99 })).toBe('SELECT')
  })
})

describe('resolveQualifier', () => {
  it('reads an alias out of the statement, with or without AS', () => {
    expect(resolveQualifier('SELECT o. FROM orders o', 'o', TABLES)?.name).toBe('orders')
    expect(resolveQualifier('SELECT u. FROM users AS u', 'u', TABLES)?.name).toBe('users')
  })

  it('falls back to a bare table name, so a qualifier that was never aliased still works', () => {
    expect(resolveQualifier('SELECT orders. FROM orders', 'orders', TABLES)?.name).toBe('orders')
  })

  it('answers nothing for a name that is neither', () => {
    expect(resolveQualifier('SELECT x. FROM orders o', 'x', TABLES)).toBeNull()
  })
})

describe('completeSql', () => {
  it('offers tables after a clause that takes a relation', () => {
    expect(labels('SELECT * FROM ', 15)).toEqual(['orders', 'users', 'billing.invoices'])
    expect(labels('SELECT * FROM orders JOIN ', 27)).toEqual(['orders', 'users', 'billing.invoices'])
    expect(labels('INSERT INTO ', 13)).toEqual(['orders', 'users', 'billing.invoices'])
  })

  it("offers exactly that table's columns after an alias, and nothing else", () => {
    const items = completeSql('SELECT o. FROM orders o', { line: 1, column: 10 }, TABLES)
    expect(items.map((i) => i.label)).toEqual(['id', 'total'])
    expect(items.every((i) => i.kind === 'column')).toBe(true)
    expect(items[1]!.detail).toBe('numeric · orders')
  })

  it('drills into a schema qualifier by offering its tables unqualified', () => {
    expect(labels('SELECT * FROM billing.', 23)).toEqual(['invoices'])
  })

  it('leads with the columns of the tables this statement already mentions', () => {
    const items = labels('SELECT  FROM orders', 8)
    expect(items.slice(0, 2)).toEqual(['id', 'total'])
    expect(items).toContain('SELECT')
  })

  it('deduplicates a column name shared by two mentioned tables', () => {
    const items = labels('SELECT  FROM orders JOIN users ON 1=1', 8)
    expect(items.filter((label) => label === 'id')).toHaveLength(1)
    expect(items.slice(0, 3)).toEqual(['id', 'total', 'email'])
  })

  it('answers keywords and tables when nothing in the statement narrows it', () => {
    const items = labels('', 1)
    expect(items).toContain('SELECT')
    expect(items).toContain('orders')
  })
})

describe('the completions route', () => {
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
      CREATE TABLE orders (id serial PRIMARY KEY, total numeric);
      CREATE SCHEMA billing;
      CREATE TABLE billing.invoices (number text);
    `)
    svc = await bootWithDatabase({ DATABASE_URL: pg.url })
    ;({ worktree } = await primaryWorktree(svc))
  })
  afterEach(() => svc.close())

  const complete = async (text: string, column: number, line = 1) => {
    const res = await svc.post(`/v1/worktrees/${worktree.id}/database/completions`, { text, position: { line, column } })
    if (res.status !== 200) throw new Error(`${res.status} ${JSON.stringify(res.body)}`)
    return (res.body as DatabaseCompletions).items
  }

  it("offers the catalog's tables after FROM and a table's columns after its alias", async () => {
    await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
    expect((await complete('SELECT * FROM ', 15)).map((i) => i.label)).toEqual(['billing.invoices', 'orders'])
    expect(await complete('SELECT o.\nFROM orders o', 10)).toEqual([
      { label: 'id', kind: 'column', detail: 'integer · orders' },
      { label: 'total', kind: 'column', detail: 'numeric · orders' },
    ])
  })

  it('answers no items, rather than an error, when the worktree is not connected', async () => {
    expect(await complete('SELECT * FROM ', 15)).toEqual([])
    expect(await complete('SELECT ', 8)).toEqual([])
  })

  it('sees a table created from the console', async () => {
    await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
    await svc.post(`/v1/worktrees/${worktree.id}/database/query`, { sql: 'CREATE TABLE users (email text)' })
    expect((await complete('SELECT * FROM ', 15)).map((i) => i.label)).toContain('users')
  })

  it(`answers at most ${MAX_COMPLETIONS} items`, async () => {
    await pg.exec(Array.from({ length: MAX_COMPLETIONS + 10 }, (_, i) => `CREATE TABLE t${i} (id int);`).join('\n'))
    await svc.post(`/v1/worktrees/${worktree.id}/database/connect`)
    expect(await complete('SELECT * FROM ', 15)).toHaveLength(MAX_COMPLETIONS)
  })

  it('refuses a request without text and a 1-based position, or with text over 2 MiB', async () => {
    const path = `/v1/worktrees/${worktree.id}/database/completions`
    expect((await svc.post(path, { text: 'SELECT ', position: { line: 0, column: 1 } })).status).toBe(400)
    expect((await svc.post(path, { text: 'SELECT ', position: { line: 1, column: 1.5 } })).status).toBe(400)
    expect((await svc.post(path, { position: { line: 1, column: 1 } })).status).toBe(400)
    expect((await svc.post(path, { text: 'SELECT ' })).status).toBe(400)
    expect((await svc.post(path, { text: 'x'.repeat(MAX_SCRATCH_BYTES + 1), position: { line: 1, column: 1 } })).status).toBe(413)
  })
})
