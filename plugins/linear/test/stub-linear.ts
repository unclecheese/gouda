import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** Who a key belongs to, as Linear's `viewer` describes them. Null for an application's token. */
export type StubViewer = { name: string; organization: { name: string } } | null

/** Linear's GraphQL API, answering by the operation each query names. */
export async function stubLinear() {
  const state = {
    /** The keys Linear accepts, and whose each is. */
    keys: new Map<string, StubViewer>([['lin_api_acme', { name: 'Ada Lovelace', organization: { name: 'Acme' } }]]),
    /** The next request is answered with this status instead. */
    failNext: null as 401 | 403 | 500 | null,
    requests: [] as Array<{ query: string; variables: Record<string, unknown>; authorization: string | null }>,
  }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const unauthenticated = { errors: [{ message: 'Authentication required, not authenticated', extensions: { code: 'AUTHENTICATION_ERROR' } }] }

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/graphql') return send(res, 404, { message: 'Not Found' })
      const { query, variables = {} } = JSON.parse(raw) as { query: string; variables?: Record<string, unknown> }
      const authorization = req.headers.authorization ?? null
      state.requests.push({ query, variables, authorization })
      if (state.failNext) {
        const status = state.failNext
        state.failNext = null
        return send(res, status, status === 500 ? { errors: [{ message: 'Internal server error' }] } : unauthenticated)
      }
      if (!authorization || !state.keys.has(authorization)) return send(res, 401, unauthenticated)
      if (/^\s*query Viewer\b/.test(query)) return send(res, 200, { data: { viewer: state.keys.get(authorization) } })
      send(res, 400, { errors: [{ message: `The stub doesn't answer ${query}` }] })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    state,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
