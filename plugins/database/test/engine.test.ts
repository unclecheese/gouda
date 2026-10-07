import pg from 'pg'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { DatabaseEngine } from '../src/server/engine.ts'
import { startPostgres, type TestPostgres } from './postgres.ts'

let postgres: TestPostgres
beforeAll(async () => {
  postgres = await startPostgres()
})
afterAll(() => postgres.close())

const outside = async (sql: string) => {
  const client = new pg.Client(postgres.url)
  await client.connect()
  try {
    return (await client.query(sql)).rows
  } finally {
    await client.end()
  }
}

test('each query runs in its own transaction with a local 15s statement timeout', async () => {
  const engine = new DatabaseEngine()
  await engine.connect('w1', postgres.url)
  expect((await engine.query('w1', "SELECT current_setting('statement_timeout') AS t")).rows).toEqual([['15s']])
  expect(await outside('SHOW statement_timeout')).toEqual([{ statement_timeout: '0' }])
  await expect(engine.query('w1', 'CREATE TABLE half_done (id integer); SELECT 1/0')).rejects.toThrow(/division by zero/)
  expect(await outside("SELECT to_regclass('half_done') AS t")).toEqual([{ t: null }])
  await engine.close()
})

test('a query reads at most one row past the cap, however many it would return', async () => {
  const engine = new DatabaseEngine()
  await engine.connect('w1', postgres.url)
  await outside('CREATE SEQUENCE produced')
  const result = await engine.query('w1', "SELECT nextval('produced') AS n FROM generate_series(1, 100000)")
  expect(result.rows).toHaveLength(500)
  expect(result.truncated).toBe(true)
  expect(Number((await outside('SELECT last_value FROM produced'))[0].last_value)).toBeLessThanOrEqual(501)
  await engine.close()
})

test('a script of several statements returns its last result, capped, with columns named twice kept apart', async () => {
  const engine = new DatabaseEngine()
  await engine.connect('w1', postgres.url)
  const script = await engine.query('w1', 'CREATE TEMP TABLE t (id integer); SELECT 1 AS a, 2 AS a FROM generate_series(1, 700)')
  expect(script).toMatchObject({ command: 'SELECT', columns: ['a', 'a'], rowCount: 700, truncated: true })
  expect(script.rows).toHaveLength(500)
  expect(script.rows[0]).toEqual(['1', '2'])
  const small = await engine.query('w1', 'SELECT 1 AS n; SELECT 2 AS m')
  expect(small).toMatchObject({ columns: ['m'], rows: [['2']], rowCount: 1, truncated: false })
  await engine.close()
})
