import { HttpError } from '@gouda/server/http.ts'
import { needsAuth } from '@gouda/plugin-sources/server/provider.ts'

const TIMEOUT_MS = 4_000

const unavailable = () => new HttpError(502, 'linear_unavailable', "Linear didn't answer. Try again soon.")

/**
 * Asks Linear's GraphQL API. A personal API key goes in `Authorization` as it is: `Bearer` is for
 * OAuth tokens.
 */
export async function linearQuery<T>(apiBase: string, key: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${apiBase}/graphql`, {
    method: 'POST',
    headers: { authorization: key, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {
    throw unavailable()
  })
  if (res.status === 401 || res.status === 403) throw needsAuth('Linear turned down this key.')
  if (!res.ok) throw unavailable()
  const { data, errors } = (await res.json().catch(() => ({}))) as { data?: T | null; errors?: unknown[] }
  if (errors?.length || !data) throw unavailable()
  return data
}
