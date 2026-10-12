import { HttpError } from '@gouda/server/http.ts'
import { urlSourceLabel } from '../contract.ts'
import type { ConnectionTarget } from './connection-url.ts'
import { errorMessage } from './engine.ts'

// Socket failures, and Postgres still starting up, all mean nothing is ready to answer.
const UNREACHABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', '57P03'])
const AUTH = new Set(['28P01', '28000'])
const MISSING = '3D000'
// The driver's own timeouts and dropped startups, which carry no code.
const NO_ANSWER = /timeout|Connection terminated/i
// A server that asks for a password the URL doesn't have.
const NO_PASSWORD = /^SASL: .*password/

const codeOf = (error: unknown): string | undefined => {
  const first = error instanceof AggregateError ? error.errors[0] : error
  const code = (first as { code?: unknown } | null)?.code ?? (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/** A failed connect as a refusal the tool can explain: its kind, the URL's parts it names and the driver's message, never the URL. */
export function connectRefusal(error: unknown, target: ConnectionTarget): HttpError {
  if (error instanceof HttpError) return error
  const { source } = target
  const code = codeOf(error)
  const detail = errorMessage(error)
  const from = `(from ${urlSourceLabel(source)})`
  if ((code && AUTH.has(code)) || NO_PASSWORD.test(detail)) {
    return new HttpError(422, 'database_auth', `The database refused the login for ${target.user} ${from}.`, { user: target.user, source, detail })
  }
  if (code === MISSING) {
    return new HttpError(422, 'database_missing', `There's no database called ${target.database} ${from}.`, { database: target.database, source, detail })
  }
  if ((code && UNREACHABLE.has(code)) || (!code && NO_ANSWER.test(detail))) {
    return new HttpError(422, 'database_unreachable', `Nothing is answering at ${target.host}:${target.port} ${from}.`, { host: target.host, port: target.port, source, detail })
  }
  return new HttpError(422, 'database_error', `Couldn't connect to the database ${from}.`, { source, detail })
}
