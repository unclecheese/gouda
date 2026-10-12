import { branchFromName } from '@gouda/core/command/branch-name.ts'
import { truncateBytes } from '@gouda/plugin-agents/server/context.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { SourceDetail, SourceItem } from '@gouda/plugin-sources/contract.ts'
import type { SourceProvider } from '@gouda/plugin-sources/server/provider.ts'
import type { RollbarItemDetail, RollbarItemSummary, RollbarOccurrence } from '../contract.ts'
import { rollbarGet } from './client.ts'
import { itemDetail, itemSummary, itemUrl, occurrenceOf, type RollbarRaw } from './normalize.ts'

/** Rollbar's detail stays this fresh before it's read again. */
export const DETAIL_TTL_MS = 2 * 60_000

/** Rollbar lists this many items a page, and Gouda reads at most `MAX_PAGES` of them. */
const PER_PAGE = 100
const MAX_PAGES = 3
const OCCURRENCES_PER_PAGE = 50

/** The most of a trace Claude is told while the error is linked. */
const TRACE_BYTES = 1500
const TRACE_FRAMES = 10

/** The longest slug of the title a branch carries. */
const SLUG_LENGTH = 50

const COUNTER = /^#?(\d+)$/

type Project = { id: number | string; name?: string }

export type RollbarSourceOptions = {
  apiBase?: string
}

const unavailable = () => new HttpError(502, 'rollbar_unavailable', "Rollbar didn't answer. Try again soon.")

export const identifierOf = (counter: number) => `#${counter}`

function itemOf(connectionId: string, summary: RollbarItemSummary): SourceItem<RollbarItemSummary> {
  return { provider: 'rollbar', connectionId, identifier: identifierOf(summary.counter), title: summary.title, url: itemUrl(summary.id), summary }
}

/** The newest occurrence's exception and the in-project frames nearest where it was thrown, as `file:line in method`. */
export function traceText(occurrence: RollbarOccurrence): string {
  const thrown = [occurrence.exceptionClass, occurrence.message].filter(Boolean).join(': ')
  const frames = occurrence.frames.filter((frame) => frame.inProject !== false).slice(-TRACE_FRAMES)
  const lines = frames.map((frame) => `  at ${frame.filename}${frame.line == null ? '' : `:${frame.line}`}${frame.method ? ` in ${frame.method}` : ''}`)
  return [thrown, ...lines].filter(Boolean).join('\n')
}

/** Most recently seen first. */
export function compareErrors(a: SourceItem, b: SourceItem): number {
  const left = a.summary as RollbarItemSummary
  const right = b.summary as RollbarItemSummary
  return (right.lastOccurrenceAt ?? 0) - (left.lastOccurrenceAt ?? 0) || right.counter - left.counter
}

/** A title match, or `#142` or `142` for that counter. */
function matches(summary: RollbarItemSummary, query: string): boolean {
  const counter = COUNTER.exec(query)
  return (counter != null && Number(counter[1]) === summary.counter) || summary.title.toLowerCase().includes(query.toLowerCase())
}

export function rollbarSource(options: RollbarSourceOptions = {}): SourceProvider {
  const apiBase = options.apiBase ?? 'https://api.rollbar.com'
  const project = async (token: string): Promise<Project> => {
    const found = await rollbarGet<Project>(apiBase, token, '/project')
    if (!found || found.id == null) throw unavailable()
    return found
  }
  return {
    id: 'rollbar',
    label: 'Rollbar',
    fields: [{ id: 'token', label: 'Project access token (read)', placeholder: 'read token…', secret: true }],
    hint: 'Rollbar → project → Settings → Project Access Tokens (read scope). One connection per project.',
    wholeConnection: true,
    async validate({ token }) {
      const { id, name } = await project(token!)
      const label = name || `Project ${id}`
      return { secret: token!, label: `Rollbar · ${label}`, account: label }
    },
    async scopes(conn) {
      const { id, name } = await project(conn.secret)
      return [{ id: String(id), label: name || `Project ${id}` }]
    },
    // A token reads one project, so the mapped scope is the connection itself.
    async list(conn, _scopes, query) {
      const items: SourceItem[] = []
      for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await rollbarGet<{ items?: RollbarRaw[] }>(apiBase, conn.secret, `/items?status=active&page=${page}`)
        const raw = Array.isArray(result?.items) ? result.items : []
        for (const summary of raw.map(itemSummary)) {
          if (summary && (!query || matches(summary, query))) items.push(itemOf(conn.id, summary))
        }
        if (raw.length < PER_PAGE) break
      }
      return items
    },
    compare: compareErrors,
    // Rollbar answers a counter by redirecting to the item by its id.
    async detail(conn, identifier) {
      const counter = COUNTER.exec(identifier.trim())
      if (!counter) return null
      const raw = await rollbarGet<RollbarRaw>(apiBase, conn.secret, `/item_by_counter/${counter[1]}`)
      const summary = raw && itemSummary(raw)
      if (!raw || !summary) return null
      const page = await rollbarGet<{ instances?: RollbarRaw[] }>(apiBase, conn.secret, `/item/${encodeURIComponent(summary.id)}/instances?limit=${OCCURRENCES_PER_PAGE}`)
      const instances = Array.isArray(page?.instances) ? page.instances : []
      return { ...itemOf(conn.id, summary), detail: itemDetail(summary, raw, instances) }
    },
    // A connection is one Rollbar project, mapped whole, so every item in it is in scope.
    inScopes: () => true,
    canonical(identifier) {
      const counter = COUNTER.exec(identifier.trim())
      return counter ? identifierOf(Number(counter[1])) : identifier
    },
    detailTtlMs: DETAIL_TTL_MS,
    // One occurrence, which must be the error's own.
    async part(conn, item, id) {
      if (!/^\d+$/.test(id)) return null
      const instance = await rollbarGet<RollbarRaw>(apiBase, conn.secret, `/instance/${id}`)
      if (!instance) return null
      const itemId = instance.item_id
      if (itemId != null && String(itemId) !== (item.detail as RollbarItemDetail).id) return null
      return occurrenceOf({ ...instance, id: instance.id ?? id })
    },
    summarize(item) {
      const error = item.detail as RollbarItemDetail
      const details = [
        error.level && `Level: ${error.level}`,
        error.environment && `Environment: ${error.environment}`,
        error.totalOccurrences != null && `Occurrences: ${error.totalOccurrences}`,
        error.lastOccurrenceAt != null && `Last seen: ${new Date(error.lastOccurrenceAt).toISOString()}`,
      ].filter((detail): detail is string => !!detail)
      const trace = error.newest ? traceText(error.newest) : ''
      return {
        id: `rollbar:${item.connectionId}:${item.identifier}`,
        kind: 'Rollbar error',
        label: `${item.identifier} — ${item.title}`,
        details,
        ...(trace ? { body: truncateBytes(trace, TRACE_BYTES) } : {}),
      }
    },
    seed(item: SourceDetail) {
      const { counter, title } = item.summary as RollbarItemSummary
      const slug = branchFromName(title).replaceAll('/', '-').slice(0, SLUG_LENGTH).replace(/-+$/, '')
      return {
        name: title,
        branch: slug ? `rollbar-${counter}-${slug}` : `rollbar-${counter}`,
        prompt: `Investigate Rollbar error #${counter} and find the cause. The newest stack trace is in your context.`,
      }
    },
  }
}
