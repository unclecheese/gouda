import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import { branchFromName } from '@gouda/core/command/branch-name.ts'
import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import { badRequest, conflict, HttpError, notFound } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type {
  CachedSourceDetail,
  ConnectionStatus,
  ProjectSource,
  ProjectSourcesChanged,
  SourceDetail,
  SourceFailure,
  SourceItem,
  SourceItemList,
  SourceItemsChanged,
  SourceLinksChanged,
  SourceProviderInfo,
  SourceSeed,
} from '../contract.ts'
import { ConnectionStore } from './connections.ts'
import { issuesSection, type LinkedItem } from './context.ts'
import { openSourcesDatabase } from './db.ts'
import { ItemCache } from './items.ts'
import { LinkStore } from './links.ts'
import { ProjectSourceStore } from './project-sources.ts'
import { needsAuth, type OpenConnection, type SourceConnector, type SourceProvider } from './provider.ts'
import { sourceTools, type SourceAccess } from './tools.ts'

const REFRESH_MS = 10 * 60_000

export type SourcesPluginOptions = {
  providers: SourceProvider[]
  now?: () => number
  /** How often linked items are read again in the background. 0 turns it off, for tests. */
  refreshMs?: number
}

export type SourcesPlugin = ServerPlugin & {
  /** The items linked to a worktree, as a section of what Claude is told. */
  contextSection: ContextSection
  /** Claude's tools for reading linked items and commenting on them. */
  agentTools: AgentTool[]
}

/** At most this many identifiers are looked up at once. */
const LOOKUP_LIMIT = 50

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

const notInProject = () => new HttpError(404, 'not_in_project', "That item isn't in the teams or projects this project shows.")

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

const failureOf = (error: unknown): HttpError =>
  error instanceof HttpError ? error : new HttpError(502, 'source_unavailable', error instanceof Error ? error.message : String(error))

/** The fields that validate a stored key again: its value in the provider's secret field. */
const refill = (provider: SourceConnector, secret: string): Record<string, string> => {
  const field = provider.fields.find((f) => f.secret) ?? provider.fields[0]!
  return { [field.id]: secret }
}

export function sourcesPlugin(options: SourcesPluginOptions): SourcesPlugin {
  const { providers } = options
  const now = options.now ?? Date.now
  const providerOf = (id: unknown): SourceProvider => {
    const provider = providers.find((p) => p.id === id)
    if (!provider) throw badRequest('unknown_provider', `Gouda can't connect ${typeof id === 'string' ? id : 'that'}.`)
    return provider
  }
  // What Claude's section and tools read with while the plugin runs. Before it starts, nothing is linked.
  let started: SourceAccess | null = null
  const live = () => {
    if (!started) throw new Error('The sources plugin has not started.')
    return started
  }
  return {
    id: 'sources',
    contextSection: issuesSection((worktreeId) => started?.linked(worktreeId) ?? []),
    agentTools: sourceTools({
      providers,
      linked: (worktreeId) => started?.linked(worktreeId) ?? [],
      mapped: (worktreeId, provider) => started?.mapped(worktreeId, provider) ?? new Map(),
      detail: (...args) => live().detail(...args),
      comment: (...args) => live().comment(...args),
    }),
    init(ctx) {
      const db = openSourcesDatabase(ctx.dataDir)
      const connections = new ConnectionStore(db, ctx.dataKey)
      const mapping = new ProjectSourceStore(db)
      const cache = new ItemCache(db)
      const links = new LinkStore(db)
      const announce = () => ctx.events.publish('sources:connections', connections.list())
      const announceLinks = (worktreeId: string) => ctx.events.publish('sources:links', { worktreeId, links: links.list(worktreeId) } satisfies SourceLinksChanged)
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
       * Items read from several connections, ordered together. One that fails is reported beside the others' items;
       * when all fail, the failure is the answer, so it never looks like an empty list.
       */
      const gather = async (provider: SourceProvider, reads: Array<[string, (conn: OpenConnection) => Promise<SourceItem[]>]>): Promise<SourceItemList> => {
        const settled = await Promise.allSettled(reads.map(([id, read]) => use(id, read)))
        const items: SourceItem[] = []
        const failed: Array<{ connectionId: string; error: HttpError }> = []
        settled.forEach((result, i) => {
          if (result.status === 'fulfilled') items.push(...result.value)
          else failed.push({ connectionId: reads[i]![0], error: failureOf(result.reason) })
        })
        if (reads.length && failed.length === reads.length) throw (failed.find((f) => f.error.code === 'needs_auth') ?? failed[0]!).error
        cache.keepSummaries(items, now())
        const failures = failed.map(({ connectionId, error }): SourceFailure => ({ connectionId, error: error.code, message: error.message }))
        return { items: items.sort(provider.compare), failures }
      }

      /** Every mapped connection's items. */
      const listItems = (projectId: string, provider: SourceProvider, read: (conn: OpenConnection, scopes: string[]) => Promise<SourceItem[]>) =>
        gather(provider, [...mapping.scopesFor(projectId, provider.id)].map(([id, scopes]) => [id, (conn) => read(conn, scopes)]))

      /** The connection a request names in `?connection=`, which must be one of `provider`'s. */
      const connectionFor = (c: Context, provider: SourceProvider): string => {
        const id = c.req.query('connection')
        if (!id) throw badRequest('missing_connection', 'Say which connection the item is from.')
        if (connections.get(id).provider !== provider.id) throw notFound('Connection')
        return id
      }

      /**
       * The item from the cache while it's younger than the provider's TTL, else read again. When reading
       * again fails, the cached copy is the answer, marked with why.
       */
      const readDetail = async (provider: SourceProvider, connectionId: string, given: string, refresh: boolean): Promise<CachedSourceDetail> => {
        const identifier = provider.canonical(given)
        const cached = cache.detail({ provider: provider.id, connectionId, identifier })
        if (cached && !refresh && now() - cached.fetchedAt < provider.detailTtlMs) return { ...cached.item, fetchedAt: cached.fetchedAt, stale: null }
        try {
          const item = await use(connectionId, (conn) => provider.detail(conn, identifier))
          if (!item) throw notFound('Item')
          const fetchedAt = now()
          cache.keepDetail(item, fetchedAt)
          return { ...item, fetchedAt, stale: null }
        } catch (error) {
          if (!cached) throw error
          const failure = failureOf(error)
          return { ...cached.item, fetchedAt: cached.fetchedAt, stale: { error: failure.code, message: failure.message } }
        }
      }

      /** The provider's seed for `item`, with a branch Gouda would refuse derived from the name instead. */
      const seedOf = (provider: SourceProvider, item: SourceDetail): SourceSeed => {
        const seed = provider.seed(item)
        return isSafeBranchName(seed.branch) ? seed : { ...seed, branch: branchFromName(seed.name) }
      }

      /** Refuses a connection the project doesn't map, so a project never reaches items it doesn't show. */
      const mappedFor = (projectId: string, provider: SourceProvider, connectionId: string): void => {
        if (!mapping.scopesFor(projectId, provider.id).has(connectionId)) throw notFound('Item')
      }

      /** Refuses an item outside the teams or projects the project maps of its connection. */
      const inProject = (projectId: string, provider: SourceProvider, item: SourceDetail): void => {
        const scopes = mapping.scopesFor(projectId, provider.id).get(item.connectionId)
        if (!scopes || !provider.inScopes(item, scopes)) throw notInProject()
      }

      /** Posts a comment on the item, read first so the source's own id for it is at hand. */
      const comment = async (provider: SourceProvider, connectionId: string, identifier: string, request: { body: string; parentId?: string; idempotencyKey: string }) => {
        const item = await readDetail(provider, connectionId, identifier, false)
        await use(connectionId, (conn) => provider.comment!(conn, item, request))
      }

      const linked = (worktreeId: string): LinkedItem[] =>
        links.list(worktreeId).flatMap((link) => {
          const provider = providers.find((p) => p.id === link.provider)
          return provider ? [{ link, provider, item: cache.detail(link)?.item ?? null }] : []
        })

      /**
       * Reads every item a live worktree links again, so Claude's context stays current, and publishes
       * those that answered. A connection that needs a new key is left alone.
       */
      const refreshLinked = async () => {
        const active = new Set(ctx.worktrees.list().filter((w) => w.archivedAt == null).map((w) => w.id))
        const connected = new Set(connections.list().filter((c) => c.status === 'connected').map((c) => c.id))
        const keys = new Map(links.all()
          .filter((link) => active.has(link.worktreeId) && connected.has(link.connectionId))
          .map((link) => [JSON.stringify([link.provider, link.connectionId, link.identifier]), link]))
        const items: SourceItem[] = []
        for (const link of keys.values()) {
          const provider = providers.find((p) => p.id === link.provider)
          if (!provider) continue
          try {
            const { detail: _detail, fetchedAt: _fetchedAt, stale, ...item } = await readDetail(provider, link.connectionId, link.identifier, true)
            if (!stale) items.push(item)
          } catch {
            // Gouda's copy stays as it was until the next round.
          }
        }
        if (items.length) ctx.events.publish('sources:items', { items } satisfies SourceItemsChanged)
      }
      let refreshing: Promise<void> | null = null
      const refreshMs = options.refreshMs ?? REFRESH_MS
      const timer = refreshMs > 0
        ? setInterval(() => {
          refreshing ??= refreshLinked().finally(() => (refreshing = null))
        }, refreshMs)
        : null

      started = {
        providers,
        linked,
        mapped: (worktreeId, provider) => mapping.scopesFor(ctx.worktrees.get(worktreeId).projectId, provider.id),
        detail: readDetail,
        comment: async (provider, connectionId, identifier, request) => {
          await comment(provider, connectionId, identifier, request)
          await readDetail(provider, connectionId, identifier, true)
        },
      }

      ctx.onDelete((worktree) => links.forgetWorktree(worktree.id))
      ctx.onRemoveProject((project) => mapping.forgetProject(project.id))
      ctx.onClose(async () => {
        if (timer) clearInterval(timer)
        await refreshing
        started = null
        db.close()
      })

      const { app } = ctx
      app.get('/v1/sources/providers', (c) => c.json(providers.map(({ id, label, fields, hint, wholeConnection }): SourceProviderInfo => ({ id, label, fields, hint, ...(wholeConnection ? { wholeConnection } : {}) }))))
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
        links.forgetConnection(id)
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
      /** The items with these identifiers in every connection of the provider's, such as the issues a pull request names. */
      app.post('/v1/sources/:provider/lookup', async (c) => {
        const provider = providerOf(c.req.param('provider'))
        const { identifiers } = await bodyOf(c)
        if (!Array.isArray(identifiers) || identifiers.some((i) => typeof i !== 'string')) throw badRequest('invalid_identifiers', 'Send the identifiers as a list.')
        const lookup = provider.lookup?.bind(provider)
        if (!lookup) throw badRequest('no_lookup', `Gouda can't look up ${provider.label} items.`)
        const wanted = [...new Set(identifiers.map((i: string) => i.trim()).filter(Boolean))].slice(0, LOOKUP_LIMIT)
        const ids = wanted.length ? connections.list().filter((conn) => conn.provider === provider.id).map((conn) => conn.id) : []
        return c.json(await gather(provider, ids.map((id) => [id, (conn) => lookup(conn, wanted)])))
      })
      app.get('/v1/sources/:provider/items/:identifier', async (c) => {
        const provider = providerOf(c.req.param('provider'))
        const refresh = c.req.query('refresh') === '1'
        return c.json(await readDetail(provider, connectionFor(c, provider), c.req.param('identifier'), refresh))
      })
      app.post('/v1/sources/:provider/items/:identifier/comments', async (c) => {
        const provider = providerOf(c.req.param('provider'))
        const connectionId = connectionFor(c, provider)
        const identifier = c.req.param('identifier')
        const { body, parentId } = await bodyOf(c)
        if (!provider.comment) throw badRequest('comments_unsupported', `Gouda can't comment on ${provider.label} items.`)
        if (typeof body !== 'string' || !body.trim()) throw badRequest('missing_body', 'Write a comment first.')
        if (parentId !== undefined && typeof parentId !== 'string') throw badRequest('invalid_parent', 'Reply to a comment by its id.')
        await comment(provider, connectionId, identifier, { body: body.trim(), parentId, idempotencyKey: randomUUID() })
        return c.json(await readDetail(provider, connectionId, identifier, true), 201)
      })
      app.get('/v1/sources/:provider/items/:identifier/parts/:part', async (c) => {
        const provider = providerOf(c.req.param('provider'))
        const connectionId = connectionFor(c, provider)
        const part = provider.part?.bind(provider)
        if (!part) throw badRequest('no_parts', `Gouda can't read parts of ${provider.label} items.`)
        const item = await readDetail(provider, connectionId, c.req.param('identifier'), false)
        const found = await use(connectionId, (conn) => part(conn, item, c.req.param('part')))
        if (found == null) throw notFound('That part')
        return c.json(found)
      })
      app.get('/v1/projects/:id/sources/:provider/items/:identifier/seed', async (c) => {
        const project = ctx.projects.get(c.req.param('id'))
        const provider = providerOf(c.req.param('provider'))
        const connectionId = connectionFor(c, provider)
        mappedFor(project.id, provider, connectionId)
        const item = await readDetail(provider, connectionId, c.req.param('identifier'), false)
        inProject(project.id, provider, item)
        return c.json(seedOf(provider, item))
      })
      /**
       * Starts a worktree for an item, as checking out a pull request does: named and branched for it,
       * marked as made for it, and linked to it. An item a live worktree already links is refused.
       */
      app.post('/v1/projects/:id/sources/:provider/items/:identifier/worktree', async (c) => {
        const project = ctx.projects.get(c.req.param('id'))
        const provider = providerOf(c.req.param('provider'))
        const connectionId = connectionFor(c, provider)
        const identifier = c.req.param('identifier')
        mappedFor(project.id, provider, connectionId)
        const holders = new Set(links.holders({ provider: provider.id, connectionId, identifier }))
        const held = ctx.worktrees.list().find((w) => w.archivedAt == null && holders.has(w.id))
        if (held) throw conflict('item_has_worktree', `${identifier} is already being worked on in ${held.name}.`, { worktreeId: held.id })
        const item = await readDetail(provider, connectionId, identifier, false)
        inProject(project.id, provider, item)
        const seed = seedOf(provider, item)
        const body = await bodyOf(c)
        const worktree = await ctx.worktreeOps.create(
          project.id,
          { kind: 'new', name: textOf(body.name) ?? seed.name, branch: textOf(body.branch) ?? seed.branch, base: textOf(body.base) },
          { origin: { kind: 'issue', provider: provider.id, identifier } },
        )
        links.link(worktree.id, item, now())
        announceLinks(worktree.id)
        return c.json(ctx.worktrees.get(worktree.id), 201)
      })
      app.get('/v1/worktrees/:id/links', (c) => c.json(links.list(c.req.param('id'))))
      app.post('/v1/worktrees/:id/links', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const body = await bodyOf(c)
        const provider = providerOf(body.provider)
        const connectionId = textOf(body.connectionId)
        const identifier = textOf(body.identifier)
        if (!connectionId || connections.get(connectionId).provider !== provider.id) throw notFound('Connection')
        if (!identifier) throw badRequest('missing_identifier', 'Say which item to link.')
        mappedFor(worktree.projectId, provider, connectionId)
        const item = await readDetail(provider, connectionId, identifier, false)
        inProject(worktree.projectId, provider, item)
        links.link(worktree.id, item, now())
        announceLinks(worktree.id)
        return c.json(links.list(worktree.id), 201)
      })
      app.delete('/v1/worktrees/:id/links', (c) => {
        const worktreeId = ctx.worktrees.get(c.req.param('id')).id
        const provider = providerOf(c.req.query('provider'))
        links.unlink(worktreeId, { provider: provider.id, connectionId: connectionFor(c, provider), identifier: c.req.query('identifier') ?? '' })
        announceLinks(worktreeId)
        return c.json(links.list(worktreeId))
      })
    },
  }
}
