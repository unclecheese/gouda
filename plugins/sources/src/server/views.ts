import { randomUUID } from 'node:crypto'
import type { Database } from '@gouda/server/db.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { badRequest } from '@gouda/server/http.ts'
import { ISSUE_VIEW_QUERY_MAX, type IssueView } from '../contract.ts'

const MAX_VIEWS = 50
const NAME_MAX = 60
const ID = /^[\w-]{1,64}$/

/** A view as sent, checked: a provider Gouda has, a name, terms within the limit, and an id, made up for a new one. */
function viewOf(input: unknown, providers: ReadonlySet<string>): IssueView {
  const { id, provider, name, query } = (input ?? {}) as Record<string, unknown>
  if (typeof provider !== 'string' || !providers.has(provider)) throw badRequest('bad_view', 'Each view is of a source Gouda has.')
  if (typeof name !== 'string' || !name.trim()) throw badRequest('bad_view', 'Give each view a name.')
  if (name.trim().length > NAME_MAX) throw badRequest('bad_view', `A view's name runs to ${NAME_MAX} characters at most.`)
  if (typeof query !== 'string') throw badRequest('bad_view', 'Give each view its search terms, or none for every issue.')
  if (query.trim().length > ISSUE_VIEW_QUERY_MAX) throw badRequest('bad_query', `Search terms run to ${ISSUE_VIEW_QUERY_MAX} characters at most.`)
  if (id !== undefined && (typeof id !== 'string' || !ID.test(id))) throw badRequest('bad_view', 'A view id is letters, digits, - and _.')
  return { id: id ?? randomUUID(), provider, name: name.trim(), query: query.trim().replace(/\s+/g, ' ') }
}

/** The Issues section's saved views, in the order it offers them, the same in every project. */
export class IssueViews {
  readonly #db: Database
  readonly #events: EventBus
  readonly #providers: ReadonlySet<string>

  constructor(db: Database, events: EventBus, providers: ReadonlySet<string>) {
    this.#db = db
    this.#events = events
    this.#providers = providers
  }

  list(): IssueView[] {
    return this.#db.all<IssueView>('SELECT id, provider, name, query FROM issue_views ORDER BY position')
  }

  /** Puts `input` in place of every view, announcing `sources:views`. */
  save(input: unknown): IssueView[] {
    if (!Array.isArray(input)) throw badRequest('bad_view', 'Send the views as a list.')
    if (input.length > MAX_VIEWS) throw badRequest('bad_view', `Keep ${MAX_VIEWS} views at most.`)
    const views = input.map((view) => viewOf(view, this.#providers))
    if (new Set(views.map((view) => view.id)).size !== views.length) throw badRequest('bad_view', 'Two views share an id.')
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM issue_views')
      views.forEach((view, position) => this.#db.run('INSERT INTO issue_views (id, position, provider, name, query) VALUES (?, ?, ?, ?, ?)', view.id, position, view.provider, view.name, view.query))
    })
    const saved = this.list()
    this.#events.publish('sources:views', saved)
    return saved
  }
}
