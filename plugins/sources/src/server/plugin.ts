import type { Context } from 'hono'
import { badRequest, HttpError } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { ConnectionStatus, SourceProviderInfo } from '../contract.ts'
import { ConnectionStore } from './connections.ts'
import { openSourcesDatabase } from './db.ts'
import { needsAuth, type OpenConnection, type SourceConnector } from './provider.ts'

export type SourcesPluginOptions = {
  providers: SourceConnector[]
}

const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
  const body = await c.req.json().catch(() => null)
  return body && typeof body === 'object' ? body : {}
}

/** The provider's fields from a request, each trimmed and required. */
const fieldsOf = (provider: SourceConnector, given: unknown): Record<string, string> => {
  const values = given && typeof given === 'object' ? (given as Record<string, unknown>) : {}
  return Object.fromEntries(provider.fields.map((field) => {
    const value = values[field.id]
    if (typeof value !== 'string' || !value.trim()) throw badRequest('missing_field', `Fill in ${field.label}.`)
    return [field.id, value.trim()]
  }))
}

/** The fields that validate a stored key again: its value in the provider's secret field. */
const refill = (provider: SourceConnector, secret: string): Record<string, string> => {
  const field = provider.fields.find((f) => f.secret) ?? provider.fields[0]!
  return { [field.id]: secret }
}

export function sourcesPlugin(options: SourcesPluginOptions): ServerPlugin {
  const { providers } = options
  const providerOf = (id: unknown): SourceConnector => {
    const provider = providers.find((p) => p.id === id)
    if (!provider) throw badRequest('unknown_provider', `Gouda can't connect ${typeof id === 'string' ? id : 'that'}.`)
    return provider
  }
  return {
    id: 'sources',
    init(ctx) {
      const db = openSourcesDatabase(ctx.dataDir)
      const connections = new ConnectionStore(db, ctx.dataKey)
      const announce = () => ctx.events.publish('sources:connections', connections.list())
      const mark = (id: string, status: ConnectionStatus) => {
        if (connections.get(id).status === status) return
        connections.setStatus(id, status)
        announce()
      }

      /** Makes a call with the connection's key, marking the connection when the source turns the key down. */
      const use = async <T>(id: string, call: (conn: OpenConnection) => Promise<T>): Promise<T> => {
        const secret = await connections.secret(id)
        try {
          if (secret === null) throw needsAuth("Gouda can't read this key any more. Replace it.")
          return await call({ id, secret })
        } catch (error) {
          if (error instanceof HttpError && error.code === 'needs_auth') mark(id, 'needs-auth')
          throw error
        }
      }

      ctx.onClose(() => db.close())

      const { app } = ctx
      app.get('/v1/sources/providers', (c) => c.json(providers.map(({ id, label, fields, hint }): SourceProviderInfo => ({ id, label, fields, hint }))))
      app.get('/v1/sources/connections', (c) => c.json(connections.list()))
      app.post('/v1/sources/connections', async (c) => {
        const body = await bodyOf(c)
        const provider = providerOf(body.provider)
        const key = await provider.validate(fieldsOf(provider, body.fields))
        const added = await connections.add(provider.id, key)
        announce()
        return c.json(added, 201)
      })
      app.put('/v1/sources/connections/:id', async (c) => {
        const id = c.req.param('id')
        const provider = providerOf(connections.get(id).provider)
        const key = await provider.validate(fieldsOf(provider, (await bodyOf(c)).fields))
        const replaced = await connections.replace(id, key)
        announce()
        return c.json(replaced)
      })
      app.post('/v1/sources/connections/:id/test', async (c) => {
        const id = c.req.param('id')
        const provider = providerOf(connections.get(id).provider)
        const key = await use(id, (conn) => provider.validate(refill(provider, conn.secret)))
        const tested = await connections.replace(id, key)
        announce()
        return c.json(tested)
      })
      app.delete('/v1/sources/connections/:id', (c) => {
        connections.remove(c.req.param('id'))
        announce()
        return c.body(null, 204)
      })
    },
  }
}
