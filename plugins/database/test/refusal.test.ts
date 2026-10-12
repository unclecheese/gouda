import { expect, test } from 'vitest'
import type { ConnectionTarget } from '../src/server/connection-url.ts'
import { connectRefusal } from '../src/server/refusal.ts'

const target: ConnectionTarget = { url: 'postgres://app:hunter2@db.local:5538/app_dev', source: 'env-file', parts: { host: 'db.local', port: 5538, user: 'app', database: 'app_dev' } }

const refusal = (error: unknown) => {
  const { code, message, details } = connectRefusal(error, target)
  return { error: code, message, ...details }
}

test("the driver's timeouts and dropped startups are unreachable", () => {
  for (const message of ['Connection terminated due to connection timeout', 'timeout expired', 'Connection terminated unexpectedly']) {
    expect(refusal(new Error(message))).toEqual({
      error: 'database_unreachable', message: 'Nothing is answering at db.local:5538 (from .env).', host: 'db.local', port: 5538, source: 'env-file', detail: message,
    })
  }
})

test('a database still starting up is unreachable, and a missing password is a refused login', () => {
  expect(refusal(Object.assign(new Error('the database system is starting up'), { code: '57P03' })).error).toBe('database_unreachable')
  expect(refusal(new Error('SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string'))).toMatchObject({ error: 'database_auth', user: 'app' })
})

test("anything else says so plainly, keeping the driver's words in the detail, and nothing carries the URL", () => {
  const other = refusal(Object.assign(new Error('The server does not support SSL connections'), { code: undefined }))
  expect(other).toEqual({ error: 'database_error', message: "Couldn't connect to the database (from .env).", source: 'env-file', detail: 'The server does not support SSL connections' })
  expect(JSON.stringify(other)).not.toContain('hunter2')
})
