import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import type { WorkflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { isLive, type Worktree } from '@gouda/protocol/domain.ts'
import { badRequest, conflict, HttpError, notFound } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { CachedSourceDetail, IssueDetection, IssueView, ProjectSource, ProjectSourcesChanged, SourceItemKey, SourceItemsChanged, SourceProviderInfo } from '../contract.ts'
import { ConnectionStore } from './connections.ts'
import { issuesSection } from './context.ts'
import { openSourcesDatabase } from './db.ts'
import { DetectionStore, detectionOf, matchesIn } from './detection.ts'
import { ItemCache } from './items.ts'
import { LinkStore } from './links.ts'
import { ProjectSourceStore } from './project-sources.ts'
import type { SourceConnector, SourceProvider } from './provider.ts'
import { sourcesService } from './service.ts'
import { sourceTools, type SourceAccess } from './tools.ts'
import { IssueViews } from './views.ts'
import { ISSUE_WORKTREE_KIND, issueWorktreeStep, UPDATE_ISSUE_KIND, updateIssueStep, type IssueStepServices } from './workflow-steps.ts'

const REFRESH_MS = 10 * 60_000

export type SourcesPluginOptions = {
  providers: SourceProvider[]
  now?: () => number
  /** How often linked items are read again in the background. 0 turns it off, for tests. */
  refreshMs?: number
  /** The title and description of the worktree's pull request, where issue detection can look. */
  pullOf?(worktreeId: string): { title: string; body: string | null } | null
  /** The channels published when what `pullOf` answers may have changed. */
  pullChannels?: string[]
}

export type SourcesPlugin = ServerPlugin & {
  /** The items linked to a worktree, as a section of what Claude is told. */
  contextSection: ContextSection
  /** Claude's tools for reading linked items and commenting on them. */
  agentTools: AgentTool[]
  /** Adds the steps that update an issue and open its worktree to workflows. */
  offerSteps(workflows: Pick<WorkflowsPlugin, 'register'>): void
}

/** At most this many identifiers are looked up at once. */
const LOOKUP_LIMIT = 50
/** At most this many identifiers detected in a worktree are looked up at once; the rest wait for the next look. */
const DETECT_LIMIT = 5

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

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

/** The provider's optional `name` call, bound to it, refusing with `code` and `message` when it has none. */
function capability<K extends 'mine' | 'lookup' | 'part' | 'comment' | 'update'>(provider: SourceProvider, name: K, code: string, message: string): NonNullable<SourceProvider[K]> {
  const call = provider[name] as ((...args: never[]) => unknown) | undefined
  if (!call) throw badRequest(code, message)
  return call.bind(provider) as NonNullable<SourceProvider[K]>
}

/** The fields that validate a stored key again: its value in the provider's secret field. */
const refill = (provider: SourceConnector, secret: string): Record<string, string> => ({ [provider.fields[0].id]: secret })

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
  let stepServices: IssueStepServices | null = null
  return {
    id: 'sources',
    offerSteps: (workflows) => {
      workflows.register(UPDATE_ISSUE_KIND, updateIssueStep(() => stepServices))
      workflows.register(ISSUE_WORKTREE_KIND, issueWorktreeStep(() => stepServices))
    },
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
      const detections = new DetectionStore(db)
      const views = new IssueViews(db, ctx.events, new Set(providers.map((provider) => provider.id)))
      links.carryBranchChecks((branch) => providers.flatMap((provider) => (provider.refsIn?.(branch) ?? []).map((identifier) => ({ provider: provider.id, identifier }))))
      const service = sourcesService({ ctx, providers, connections, mapping, cache, links, now })
      const { announce, announceLinks, use, gather, listItems, readDetail, seedOf, mappedFor, inProject } = service

      /** The connection a request names in `?connection=`, which must be one of `provider`'s. */
      const connectionFor = (c: Context, provider: SourceProvider): string => {
        const id = c.req.query('connection')
        if (!id) throw badRequest('missing_connection', 'Say which connection the item is from.')
        if (connections.get(id).provider !== provider.id) throw notFound('Connection')
        return id
      }

      /** The item a request names by its path and `?connection=`. */
      const itemKey = (c: Context, provider: SourceProvider) => ({ provider: provider.id, connectionId: connectionFor(c, provider), identifier: c.req.param('identifier') ?? '' })

      let refreshing: Promise<void> | null = null
      const refreshMs = options.refreshMs ?? REFRESH_MS
      const timer = refreshMs > 0
        ? setInterval(() => {
          refreshing ??= service.refreshLinked().finally(() => (refreshing = null))
        }, refreshMs)
        : null

      started = {
        providers,
        linked: service.linked,
        mapped: (worktreeId, provider) => mapping.scopesFor(ctx.worktrees.get(worktreeId).projectId, provider.id),
        detail: readDetail,
        comment: async (key, request) => void (await service.comment(key, request)),
      }

      /** The item `identifier` names in the project's sources: the first one in the teams or projects it maps. */
      const findInProject = async (projectId: string, identifier: string, refresh: boolean, within = providers): Promise<{ provider: SourceProvider; item: CachedSourceDetail }> => {
        let failure: unknown = null
        for (const provider of within) {
          for (const [connectionId, scopes] of mapping.scopesFor(projectId, provider.id)) {
            try {
              const item = await readDetail({ provider: provider.id, connectionId, identifier }, refresh)
              if (provider.inScopes(item, scopes)) return { provider, item }
            } catch (error) {
              if (!(error instanceof HttpError && error.code === 'not_found')) failure ??= error
            }
          }
        }
        if (failure) throw failure
        throw new HttpError(404, 'not_in_project', `There's no issue ${identifier} in this project's sources.`)
      }

      /** The live worktree linked to the item, if one is. */
      const heldBy = (key: SourceItemKey) => {
        const holders = new Set(links.holders(key))
        return ctx.worktrees.list().find((w) => w.archivedAt == null && holders.has(w.id))
      }

      /** A worktree started for an item, as checking out a pull request does: named and branched for it, marked as made for it, and linked to it. */
      const startWorktree = async (projectId: string, provider: SourceProvider, item: CachedSourceDetail, given: { name?: string; branch?: string; base?: string } = {}) => {
        const seed = seedOf(provider, item)
        const worktree = await ctx.worktreeOps.create(
          projectId,
          { kind: 'new', name: given.name ?? seed.name, branch: given.branch ?? seed.branch, base: given.base },
          { origin: { kind: 'issue', provider: provider.id, identifier: item.identifier } },
        )
        links.link(worktree.id, item, now())
        announceLinks(worktree.id)
        return ctx.worktrees.get(worktree.id)
      }

      /** Where the project's detection looks in a worktree: its branch, and its pull request's title and description. */
      const textsOf = (worktree: Worktree, detection: IssueDetection): string[] => {
        const pull = detection.title || detection.description ? options.pullOf?.(worktree.id) : null
        return [
          ...(detection.branch ? [worktree.branch] : []),
          ...(detection.title && pull ? [pull.title] : []),
          ...(detection.description && pull?.body ? [pull.body] : []),
        ]
      }

      /**
       * Links each live worktree to the items its branch or pull request names, as the project's detection finds them,
       * such as a worktree made on Linear's branch for an issue, or one whose pull request says "Completes ENG-42". Each
       * item is looked at once in each worktree, so unlinking sticks. A lookup that fails for any reason but the item
       * not being in the project is tried again next time, and a connection that isn't connected isn't tried.
       */
      const linkDetected = async (projectId: string) => {
        const connected = new Set(connections.list().filter((conn) => conn.status === 'connected').map((conn) => conn.id))
        const detection = detections.get(projectId)
        const naming = providers.filter((provider) => (detection.pattern || provider.refsIn) && [...mapping.scopesFor(projectId, provider.id).keys()].some((id) => connected.has(id)))
        if (!naming.length) return
        for (const worktree of ctx.worktrees.list(projectId)) {
          if (!isLive(worktree) || worktree.isPrimary) continue
          const texts = textsOf(worktree, detection)
          let linked = false
          for (const provider of naming) {
            const found = texts.flatMap((text) => (detection.pattern ? matchesIn(detection.pattern, text).map((raw) => provider.canonical(raw)) : provider.refsIn!(text)))
            const fresh = [...new Set(found)].filter((identifier) => !links.checked(worktree.id, provider.id, identifier)).slice(0, DETECT_LIMIT)
            for (const identifier of fresh) {
              try {
                links.link(worktree.id, (await findInProject(projectId, identifier, false, [provider])).item, now())
                linked = true
              } catch (error) {
                if (!(error instanceof HttpError && error.code === 'not_in_project')) continue
              }
              links.check(worktree.id, provider.id, identifier)
            }
          }
          if (linked) announceLinks(worktree.id)
        }
      }
      let linking: Promise<void> = Promise.resolve()
      const waiting = new Set<string>()
      const linkDetectedSoon = (projectId: string) => {
        if (waiting.has(projectId)) return
        waiting.add(projectId)
        linking = linking.then(() => {
          waiting.delete(projectId)
          return linkDetected(projectId)
        }).catch(() => {})
      }
      const linkAllSoon = () => {
        for (const project of ctx.projects.list()) linkDetectedSoon(project.id)
      }
      const pullChannels = new Set(options.pullChannels ?? [])
      const unsubscribe = ctx.events.subscribe((channel, payload) => {
        const projectId = (payload as { projectId?: unknown } | null)?.projectId
        if ((channel === 'worktrees:changed' || channel === 'sources:projects') && typeof projectId === 'string') linkDetectedSoon(projectId)
        if (channel === 'sources:connections' || pullChannels.has(channel)) linkAllSoon()
      })
      linkAllSoon()

      const keyOf = (provider: SourceProvider, item: CachedSourceDetail): SourceItemKey => ({ provider: provider.id, connectionId: item.connectionId, identifier: item.identifier })

      stepServices = {
        projectOf: (worktreeId) => ctx.worktrees.get(worktreeId).projectId,
        update: async (projectId, identifier, { comment, idempotencyKey, ...change }) => {
          const { provider, item } = await findInProject(projectId, identifier, true)
          const key = keyOf(provider, item)
          const changing = change.assignee !== undefined || change.state !== undefined
          const update = changing ? capability(provider, 'update', 'updates_unsupported', `Gouda can't change ${provider.label} items.`) : provider.update?.bind(provider)
          const updated = update ? await use(item.connectionId, (conn) => update(conn, item, change)) : { assignee: null, state: null }
          if (comment) {
            capability(provider, 'comment', 'comments_unsupported', `Gouda can't comment on ${provider.label} items.`)
            await service.comment(key, { body: comment, idempotencyKey })
          }
          const { detail: _detail, fetchedAt: _fetchedAt, stale: _stale, ...summary } = await readDetail(key, true)
          ctx.events.publish('sources:items', { items: [summary] } satisfies SourceItemsChanged)
          return { item: { ...item, ...summary }, updated }
        },
        worktree: async (projectId, identifier) => {
          const { provider, item } = await findInProject(projectId, identifier, false)
          const held = heldBy(keyOf(provider, item))
          if (held) return { worktree: held, created: false, item }
          return { worktree: await startWorktree(projectId, provider, item), created: true, item }
        },
      }

      ctx.onDelete((worktree) => links.forgetWorktree(worktree.id))
      ctx.onRemoveProject((project) => {
        mapping.forgetProject(project.id)
        detections.forgetProject(project.id)
      })
      ctx.onClose(async () => {
        if (timer) clearInterval(timer)
        unsubscribe()
        await Promise.all([refreshing, linking])
        started = null
        stepServices = null
        db.close()
      })

      const { app } = ctx
      app.get('/v1/sources/views', (c) => c.json(views.list() satisfies IssueView[]))
      app.put('/v1/sources/views', async (c) => c.json(views.save(await bodyOf(c)) satisfies IssueView[]))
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
      app.get('/v1/sources/projects', (c) => c.json(mapping.projects()))
      app.get('/v1/projects/:id/sources', (c) => c.json(mapping.list(ctx.projects.get(c.req.param('id')).id)))
      app.get('/v1/projects/:id/sources/detection', (c) => c.json(detections.get(ctx.projects.get(c.req.param('id')).id) satisfies IssueDetection))
      app.put('/v1/projects/:id/sources/detection', async (c) => {
        const projectId = ctx.projects.get(c.req.param('id')).id
        detections.write(projectId, detectionOf(await bodyOf(c)))
        linkDetectedSoon(projectId)
        return c.json(detections.get(projectId) satisfies IssueDetection)
      })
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
        return c.json(await listItems(projectId, provider, capability(provider, 'mine', 'no_mine', `${provider.label} doesn't assign items to people.`)))
      })
      /** The items with these identifiers in every connection of the provider's, such as the issues a pull request names. */
      app.post('/v1/sources/:provider/lookup', async (c) => {
        const provider = providerOf(c.req.param('provider'))
        const { identifiers } = await bodyOf(c)
        if (!Array.isArray(identifiers) || identifiers.some((i) => typeof i !== 'string')) throw badRequest('invalid_identifiers', 'Send the identifiers as a list.')
        const lookup = capability(provider, 'lookup', 'no_lookup', `Gouda can't look up ${provider.label} items.`)
        const wanted = [...new Set(identifiers.map((i: string) => i.trim()).filter(Boolean))].slice(0, LOOKUP_LIMIT)
        const ids = wanted.length ? connections.list().filter((conn) => conn.provider === provider.id).map((conn) => conn.id) : []
        return c.json(await gather(provider, ids.map((id) => [id, (conn) => lookup(conn, wanted)])))
      })
      app.get('/v1/sources/:provider/items/:identifier', async (c) => {
        const provider = providerOf(c.req.param('provider'))
        const refresh = c.req.query('refresh') === '1'
        return c.json(await readDetail(itemKey(c, provider), refresh))
      })
      app.post('/v1/sources/:provider/items/:identifier/comments', async (c) => {
        const provider = providerOf(c.req.param('provider'))
        const key = itemKey(c, provider)
        const { body, parentId } = await bodyOf(c)
        capability(provider, 'comment', 'comments_unsupported', `Gouda can't comment on ${provider.label} items.`)
        if (typeof body !== 'string' || !body.trim()) throw badRequest('missing_body', 'Write a comment first.')
        if (parentId !== undefined && typeof parentId !== 'string') throw badRequest('invalid_parent', 'Reply to a comment by its id.')
        return c.json(await service.comment(key, { body: body.trim(), parentId, idempotencyKey: randomUUID() }), 201)
      })
      app.get('/v1/sources/:provider/items/:identifier/parts/:part', async (c) => {
        const provider = providerOf(c.req.param('provider'))
        const key = itemKey(c, provider)
        const part = capability(provider, 'part', 'no_parts', `Gouda can't read parts of ${provider.label} items.`)
        const item = await readDetail(key, false)
        const found = await use(key.connectionId, (conn) => part(conn, item, c.req.param('part')))
        if (found == null) throw notFound('That part')
        return c.json(found)
      })
      app.get('/v1/projects/:id/sources/:provider/items/:identifier/seed', async (c) => {
        const project = ctx.projects.get(c.req.param('id'))
        const provider = providerOf(c.req.param('provider'))
        const key = itemKey(c, provider)
        mappedFor(project.id, provider, key.connectionId)
        const item = await readDetail(key, false)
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
        const key = itemKey(c, provider)
        const { identifier } = key
        mappedFor(project.id, provider, key.connectionId)
        const held = heldBy(key)
        if (held) throw conflict('item_has_worktree', `${identifier} is already being worked on in ${held.name}.`, { worktreeId: held.id })
        const item = await readDetail(key, false)
        inProject(project.id, provider, item)
        const body = await bodyOf(c)
        return c.json(await startWorktree(project.id, provider, item, { name: textOf(body.name), branch: textOf(body.branch), base: textOf(body.base) }), 201)
      })
      app.get('/v1/sources/links', (c) => c.json(links.all()))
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
        const item = await readDetail({ provider: provider.id, connectionId, identifier }, false)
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
