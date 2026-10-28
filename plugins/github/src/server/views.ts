import { randomUUID } from 'node:crypto'
import type { Database } from '@gouda/server/db.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { badRequest } from '@gouda/server/http.ts'
import { VIEW_QUERY_MAX, type PullView } from '../contract.ts'

const MAX_VIEWS = 50
const NAME_MAX = 60
const ID = /^[\w-]{1,64}$/

/** A view as sent, checked: a name, terms within GitHub's limit, and an id, made up for a new one. */
function viewOf(input: unknown): PullView {
  const { id, name, query } = (input ?? {}) as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim()) throw badRequest('bad_view', 'Give each view a name.')
  if (name.trim().length > NAME_MAX) throw badRequest('bad_view', `A view's name runs to ${NAME_MAX} characters at most.`)
  if (typeof query !== 'string') throw badRequest('bad_view', 'Give each view its search terms, or none for every pull request.')
  if (query.trim().length > VIEW_QUERY_MAX) throw badRequest('bad_query', `Search terms run to ${VIEW_QUERY_MAX} characters at most.`)
  if (id !== undefined && (typeof id !== 'string' || !ID.test(id))) throw badRequest('bad_view', 'A view id is letters, digits, - and _.')
  return { id: id ?? randomUUID(), name: name.trim(), query: query.trim().replace(/\s+/g, ' ') }
}

/** The PR list's saved views, in the order the list offers them, the same in every project. */
export class PullViews {
  readonly #db: Database
  readonly #events: EventBus

  constructor(db: Database, events: EventBus) {
    this.#db = db
    this.#events = events
  }

  list(): PullView[] {
    return this.#db.all<PullView>('SELECT id, name, query FROM pull_views ORDER BY position')
  }

  /** Puts `input` in place of every view, announcing `github:views`. */
  save(input: unknown): PullView[] {
    if (!Array.isArray(input)) throw badRequest('bad_view', 'Send the views as a list.')
    if (input.length > MAX_VIEWS) throw badRequest('bad_view', `Keep ${MAX_VIEWS} views at most.`)
    const views = input.map(viewOf)
    if (new Set(views.map((view) => view.id)).size !== views.length) throw badRequest('bad_view', 'Two views share an id.')
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM pull_views')
      views.forEach((view, position) => this.#db.run('INSERT INTO pull_views (id, position, name, query) VALUES (?, ?, ?, ?)', view.id, position, view.name, view.query))
    })
    const saved = this.list()
    this.#events.publish('github:views', saved)
    return saved
  }
}
