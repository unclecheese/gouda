import { HttpError } from '@gouda/server/http.ts'
import { needsAuth } from './provider.ts'

const TIMEOUT_MS = 4_000

/** A source's 502, for when it can't be reached or answers with what Gouda can't read. */
export const sourceUnavailable = (provider: { id: string; label: string }) =>
  new HttpError(502, `${provider.id}_unavailable`, `${provider.label} didn't answer. Try again soon.`)

/**
 * Asks a source's API, giving up after a few seconds. Not reaching it is `sourceUnavailable`, and a 401 or 403 is
 * `needsAuth`, which marks the connection; any other answer is the caller's to read.
 */
export async function sourceFetch(provider: { id: string; label: string; turnedDown: string }, url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => {
    throw sourceUnavailable(provider)
  })
  if (res.status === 401 || res.status === 403) throw needsAuth(provider.turnedDown)
  return res
}
