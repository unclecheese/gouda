import { needsAuth } from '@gouda/plugin-sources/server/provider.ts'
import { sourceFetch, sourceUnavailable } from '@gouda/plugin-sources/server/http.ts'

export const LINEAR = { id: 'linear', label: 'Linear', turnedDown: 'Linear turned down this key.' }

type GraphQLError = { extensions?: { code?: unknown; type?: unknown } }

/** Linear turns down a key it doesn't know in GraphQL's errors, whatever the HTTP status. */
const authFailure = (error: GraphQLError) =>
  error.extensions?.code === 'AUTHENTICATION_ERROR' || (typeof error.extensions?.type === 'string' && error.extensions.type.toLowerCase() === 'authentication error')

/**
 * Asks Linear's GraphQL API. A personal API key goes in `Authorization` as it is: `Bearer` is for
 * OAuth tokens.
 */
export async function linearQuery<T>(apiBase: string, key: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await sourceFetch(LINEAR, `${apiBase}/graphql`, {
    method: 'POST',
    headers: { authorization: key, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const { data, errors } = (await res.json().catch(() => ({}))) as { data?: T | null; errors?: GraphQLError[] }
  if (Array.isArray(errors) && errors.some(authFailure)) throw needsAuth(LINEAR.turnedDown)
  if (!res.ok || errors?.length || !data) throw sourceUnavailable(LINEAR)
  return data
}
