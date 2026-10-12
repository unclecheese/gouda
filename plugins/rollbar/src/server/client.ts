import { HttpError } from '@gouda/server/http.ts'
import { needsAuth } from '@gouda/plugin-sources/server/provider.ts'

const TIMEOUT_MS = 4_000

const unavailable = () => new HttpError(502, 'rollbar_unavailable', "Rollbar didn't answer. Try again soon.")

/**
 * Reads Rollbar's REST API with a project access token, unwrapping its `{ err, result }`. Null when Rollbar
 * has no such thing.
 */
export async function rollbarGet<T>(apiBase: string, token: string, path: string): Promise<T | null> {
  const res = await fetch(`${apiBase}/api/1${path}`, {
    headers: { 'x-rollbar-access-token': token, accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {
    throw unavailable()
  })
  if (res.status === 401 || res.status === 403) throw needsAuth('Rollbar turned down this token.')
  if (res.status === 404) return null
  if (res.status === 429) throw new HttpError(429, 'rollbar_rate_limited', 'Rollbar is limiting requests. Try again in a minute.')
  if (!res.ok) throw unavailable()
  const body = (await res.json().catch(() => ({}))) as { err?: number; result?: T }
  if (body.err || body.result === undefined) throw unavailable()
  return body.result
}
