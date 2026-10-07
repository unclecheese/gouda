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
