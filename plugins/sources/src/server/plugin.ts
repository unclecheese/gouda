import type { Context } from 'hono'
import { badRequest, HttpError } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { ConnectionStatus, ProjectSource, ProjectSourcesChanged, SourceFailure, SourceItem, SourceItemList, SourceProviderInfo } from '../contract.ts'
import { ConnectionStore } from './connections.ts'
import { openSourcesDatabase } from './db.ts'
import { ItemCache } from './items.ts'
import { ProjectSourceStore } from './project-sources.ts'
import { needsAuth, type OpenConnection, type SourceConnector, type SourceProvider } from './provider.ts'

export type SourcesPluginOptions = {
  providers: SourceProvider[]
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

/** A mapping from a request, each row naming a known connection. */
const sourcesOf = (given: unknown, connections: ConnectionStore): ProjectSource[] => {
  if (!Array.isArray(given)) throw badRequest('invalid_sources', 'Send the sources as a list.')
  const known = new Set(connections.list().map((c) => c.id))
  return given.map((row) => {
    const { connectionId, scopeId } = (row ?? {}) as Record<string, unknown>
    if (typeof scopeId !== 'string' || !scopeId) throw badRequest('invalid_sources', 'Each source needs a scope.')
    if (typeof connectionId !== 'string' || !known.has(connectionId)) throw badRequest('unknown_connection', 'That connection is gone. Reopen Project settings.')
    return { connectionId, scopeId }
  })
}

const failureOf = (error: unknown): HttpError =>
  error instanceof HttpError ? error : new HttpError(502, 'source_unavailable', error instanceof Error ? error.message : String(error))

/** The fields that validate a stored key again: its value in the provider's secret field. */
const refill = (provider: SourceConnector, secret: string): Record<string, string> => {
  const field = provider.fields.find((f) => f.secret) ?? provider.fields[0]!
  return { [field.id]: secret }
}

export function sourcesPlugin(options: SourcesPluginOptions): ServerPlugin {
  const { providers } = options
  const providerOf = (id: unknown): SourceProvider => {
    const provider = providers.find((p) => p.id === id)
    if (!provider) throw badRequest('unknown_provider', `Gouda can't connect ${typeof id === 'string' ? id : 'that'}.`)
    return provider
  }
  return {
    id: 'sources',
    init(ctx) {
      const db = openSourcesDatabase(ctx.dataDir)
      const connections = new ConnectionStore(db, ctx.dataKey)
      const mapping = new ProjectSourceStore(db)
      const cache = new ItemCache(db)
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

      /**
       * Every mapped connection's items, ordered together. One that fails is reported beside the others' items;
       * when all fail, the failure is the answer, so it never looks like an empty list.
       */
      const listItems = async (
        projectId: string,
        provider: SourceProvider,
        read: (conn: OpenConnection, scopes: string[]) => Promise<SourceItem[]>,
      ): Promise<SourceItemList> => {
        const scoped = [...mapping.scopesFor(projectId, provider.id)]
        const settled = await Promise.allSettled(scoped.map(([id, scopes]) => use(id, (conn) => read(conn, scopes))))
        const items: SourceItem[] = []
        const failed: Array<{ connectionId: string; error: HttpError }> = []
        settled.forEach((result, i) => {
          if (result.status === 'fulfilled') items.push(...result.value)
          else failed.push({ connectionId: scoped[i]![0], error: failureOf(result.reason) })
        })
        if (scoped.length && failed.length === scoped.length) throw (failed.find((f) => f.error.code === 'needs_auth') ?? failed[0]!).error
        cache.keepSummaries(items)
        const failures = failed.map(({ connectionId, error }): SourceFailure => ({ connectionId, error: error.code, message: error.message }))
        return { items: items.sort(provider.compare), failures }
      }

      ctx.onRemoveProject((project) => mapping.forgetProject(project.id))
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
        const id = c.req.param('id')
        connections.remove(id)
        mapping.forgetConnection(id)
        cache.forgetConnection(id)
        announce()
        return c.body(null, 204)
      })
      app.get('/v1/sources/connections/:id/scopes', async (c) => {
        const id = c.req.param('id')
        const provider = providerOf(connections.get(id).provider)
        return c.json(await use(id, (conn) => provider.scopes(conn)))
      })
      app.get('/v1/projects/:id/sources', (c) => c.json(mapping.list(ctx.projects.get(c.req.param('id')).id)))
      app.put('/v1/projects/:id/sources', async (c) => {
        const projectId = ctx.projects.get(c.req.param('id')).id
        mapping.replace(projectId, sourcesOf((await bodyOf(c)).sources, connections))
        const sources = mapping.list(projectId)
        ctx.events.publish('sources:projects', { projectId, sources } satisfies ProjectSourcesChanged)
        return c.json(sources)
      })
      app.get('/v1/projects/:id/sources/:provider/items', async (c) => {
        const projectId = ctx.projects.get(c.req.param('id')).id
        const query = c.req.query('q')?.trim() || undefined
        const provider = providerOf(c.req.param('provider'))
        return c.json(await listItems(projectId, provider, (conn, scopes) => provider.list(conn, scopes, query)))
      })
      app.get('/v1/projects/:id/sources/:provider/mine', async (c) => {
        const projectId = ctx.projects.get(c.req.param('id')).id
        const provider = providerOf(c.req.param('provider'))
        const mine = provider.mine?.bind(provider)
        if (!mine) throw badRequest('no_mine', `${provider.label} doesn't assign items to people.`)
        return c.json(await listItems(projectId, provider, mine))
      })
    },
  }
}
