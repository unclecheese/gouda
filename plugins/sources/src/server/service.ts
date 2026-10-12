import { branchFromName } from '@gouda/core/command/branch-name.ts'
import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import { HttpError, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type {
  CachedSourceDetail,
  ConnectionStatus,
  SourceDetail,
  SourceFailure,
  SourceItem,
  SourceItemKey,
  SourceItemList,
  SourceItemsChanged,
  SourceLinksChanged,
  SourceSeed,
} from '../contract.ts'
import type { ConnectionStore } from './connections.ts'
import type { LinkedItem } from './context.ts'
import type { ItemCache } from './items.ts'
import type { LinkStore } from './links.ts'
import type { ProjectSourceStore } from './project-sources.ts'
import { needsAuth, type OpenConnection, type SourceProvider } from './provider.ts'

export type SourcesServiceDeps = {
  ctx: Pick<ServiceContext, 'worktrees' | 'events'>
  providers: readonly SourceProvider[]
  connections: ConnectionStore
  mapping: ProjectSourceStore
  cache: ItemCache
  links: LinkStore
  now: () => number
}

export type SourcesService = ReturnType<typeof sourcesService>

const notInProject = () => new HttpError(404, 'not_in_project', "That item isn't in the teams or projects this project shows.")

const failureOf = (error: unknown): HttpError =>
  error instanceof HttpError ? error : new HttpError(502, 'source_unavailable', error instanceof Error ? error.message : String(error))

/** What the sources routes and Claude's tools do with connections, the project mapping, Gouda's copy of items and links. */
export function sourcesService(deps: SourcesServiceDeps) {
  const { ctx, providers, connections, mapping, cache, links, now } = deps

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

  const providerFor = (key: SourceItemKey): SourceProvider => {
    const provider = providers.find((p) => p.id === key.provider)
    if (!provider) throw notFound('Item')
    return provider
  }

  /**
   * The item from the cache while it's younger than the provider's TTL, else read again. When reading
   * again fails, the cached copy is the answer, marked with why.
   */
  const readDetail = async (given: SourceItemKey, refresh: boolean): Promise<CachedSourceDetail> => {
    const provider = providerFor(given)
    const key = { provider: provider.id, connectionId: given.connectionId, identifier: provider.canonical(given.identifier) }
    const cached = cache.detail(key)
    if (cached && !refresh && now() - cached.fetchedAt < provider.detailTtlMs) return { ...cached.item, fetchedAt: cached.fetchedAt, stale: null }
    try {
      const item = await use(key.connectionId, (conn) => provider.detail(conn, key.identifier))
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

  /** Posts a comment on the item, read first so the source's own id for it is at hand, then reads it again. */
  const comment = async (key: SourceItemKey, request: { body: string; parentId?: string; idempotencyKey: string }): Promise<CachedSourceDetail> => {
    const provider = providerFor(key)
    const item = await readDetail(key, false)
    await use(key.connectionId, (conn) => provider.comment!(conn, item, request))
    return readDetail(key, true)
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
      .filter((link) => active.has(link.worktreeId) && connected.has(link.connectionId) && providers.some((p) => p.id === link.provider))
      .map((link) => [JSON.stringify([link.provider, link.connectionId, link.identifier]), link]))
    const items: SourceItem[] = []
    for (const link of keys.values()) {
      try {
        const { detail: _detail, fetchedAt: _fetchedAt, stale, ...item } = await readDetail(link, true)
        if (!stale) items.push(item)
      } catch {
        // Gouda's copy stays as it was until the next round.
      }
    }
    if (items.length) ctx.events.publish('sources:items', { items } satisfies SourceItemsChanged)
  }

  return { announce, announceLinks, use, gather, listItems, readDetail, seedOf, mappedFor, inProject, comment, linked, refreshLinked }
}
