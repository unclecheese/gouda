import { HttpError } from '@gouda/server/http.ts'
import { sourceFetch, sourceUnavailable } from '@gouda/plugin-sources/server/http.ts'

export const ROLLBAR = { id: 'rollbar', label: 'Rollbar', turnedDown: 'Rollbar turned down this token.' }

export const unavailable = () => sourceUnavailable(ROLLBAR)

/**
 * Reads Rollbar's REST API with a project access token, unwrapping its `{ err, result }`. Null when Rollbar
 * has no such thing.
 */
export async function rollbarGet<T>(apiBase: string, token: string, path: string): Promise<T | null> {
  const res = await sourceFetch(ROLLBAR, `${apiBase}/api/1${path}`, { headers: { 'x-rollbar-access-token': token, accept: 'application/json' } })
  if (res.status === 404) return null
  if (res.status === 429) throw new HttpError(429, 'rollbar_rate_limited', 'Rollbar is limiting requests. Try again in a minute.')
  if (!res.ok) throw unavailable()
  const body = (await res.json().catch(() => ({}))) as { err?: number; result?: T }
  if (body.err || body.result === undefined) throw unavailable()
  return body.result
}
