import type { Context } from 'hono'
import { badRequest, conflict, HttpError } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import {
  MAX_ROWS,
  MAX_SCRATCH_BYTES,
  type DatabaseAvailability,
  type DatabaseColumn,
  type DatabaseConnection,
  type DatabaseQueryResult,
  type DatabaseRows,
  type DatabaseSchemaChanged,
  type DatabaseScratch,
  type DatabaseTable,
} from '../contract.ts'
import { connectionUrl } from './connection-url.ts'
import { DatabaseEngine } from './engine.ts'
import { forgetScratch, openDatabaseStore, readScratch, writeScratch } from './store.ts'

const qid = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`

/** Driver and server failures reach the tool as 422s carrying Postgres's own message. */
function toHttpError(error: unknown): never {
  if (error instanceof HttpError) throw error
  const first = error instanceof AggregateError ? error.errors[0] : error
  const message = first instanceof Error ? first.message || (first as { code?: string }).code : String(first)
  throw new HttpError(422, 'database_error', message || 'The database refused the request.')
}

const sqlOf = async (c: Context): Promise<unknown> => ((await c.req.json().catch(() => null)) as { sql?: unknown } | null)?.sql

const tooLarge = (sql: string): boolean => Buffer.byteLength(sql) > MAX_SCRATCH_BYTES

const run = <T>(work: () => Promise<T>): Promise<T> => work().catch(toHttpError)

export function databasePlugin(): ServerPlugin {
  return {
    id: 'database',
    init(ctx) {
      const store = openDatabaseStore(ctx.dataDir)
      const engine = new DatabaseEngine({
        onSchemaChange: (worktreeId) => ctx.events.publish('database:schema-changed', { worktreeId } satisfies DatabaseSchemaChanged),
      })
      ctx.onClose(async () => {
        await engine.close()
        store.close()
      })
      ctx.onArchive((worktree) => engine.disconnect(worktree.id))
      ctx.onDelete(async (worktree) => {
        await engine.disconnect(worktree.id)
        forgetScratch(store, worktree.id)
      })

      const availability = async (): Promise<DatabaseAvailability> => {
        const live = ctx.worktrees.list().filter((w) => w.archivedAt == null)
        return Object.fromEntries(await Promise.all(live.map(async (w) => [w.id, (await connectionUrl(w, ctx.env)) !== null] as const)))
      }
      let published = ''
      const publishAvailability = async () => {
        const next = await availability()
        const text = JSON.stringify(next)
        if (text === published) return
        published = text
        ctx.events.publish('database:available', next)
      }
      ctx.onClose(ctx.events.subscribe((channel) => {
        if (channel === 'worktrees:changed') void publishAvailability()
      }))

      const tableOf = async (c: Context, worktreeId: string) => {
        const schema = c.req.query('schema')
        const name = c.req.query('name')
        if (!schema || !name) throw badRequest('bad_request', 'Both schema and name are required.')
        const table = (await engine.catalog(worktreeId)).find((t) => t.schema === schema && t.name === name)
        if (!table) throw new HttpError(404, 'unknown_table', `There's no table ${schema}.${name}.`)
        return table
      }

      const { app } = ctx
      app.get('/v1/database/available', async (c) => {
        const list = await availability()
        published = JSON.stringify(list)
        return c.json(list)
      })
      app.post('/v1/worktrees/:id/database/connect', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const url = await connectionUrl(worktree, ctx.env)
        if (!url) throw conflict('no_database', "No database found. Add DATABASE_URL to the worktree's .env.")
        return c.json((await run(() => engine.connect(worktree.id, url))) satisfies DatabaseConnection)
      })
      app.post('/v1/worktrees/:id/database/disconnect', async (c) => {
        await engine.disconnect(ctx.worktrees.get(c.req.param('id')).id)
        return c.json({ ok: true })
      })
      app.post('/v1/worktrees/:id/database/query', async (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        const sql = await sqlOf(c)
        if (typeof sql !== 'string' || !sql.trim()) throw badRequest('invalid_query', 'Write some SQL to run.')
        if (tooLarge(sql)) throw new HttpError(413, 'query_too_large', 'The query is over 2 MiB.')
        const started = performance.now()
        const result = await run(() => engine.query(id, sql))
        return c.json({ ...result, ms: Math.round(performance.now() - started) } satisfies DatabaseQueryResult)
      })
      app.get('/v1/worktrees/:id/database/scratch', (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        return c.json({ sql: readScratch(store, id) } satisfies DatabaseScratch)
      })
      app.put('/v1/worktrees/:id/database/scratch', async (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        const sql = await sqlOf(c)
        if (typeof sql !== 'string') throw badRequest('invalid_scratch', 'The scratch query is text.')
        if (tooLarge(sql)) throw new HttpError(413, 'scratch_too_large', 'The query is over 2 MiB, so it was not saved.')
        writeScratch(store, id, sql)
        return c.json({ ok: true })
      })
      app.get('/v1/worktrees/:id/database/tables', async (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        const tables = await run(() => engine.catalog(id))
        return c.json(tables.map(({ schema, name }) => ({ schema, name })) satisfies DatabaseTable[])
      })
      app.get('/v1/worktrees/:id/database/columns', async (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        return c.json((await run(() => tableOf(c, id))).columns satisfies DatabaseColumn[])
      })
      app.get('/v1/worktrees/:id/database/rows', async (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        const offset = Math.max(0, Math.floor(Number(c.req.query('offset') ?? 0)) || 0)
        return c.json(await run(async (): Promise<DatabaseRows> => {
          const table = await tableOf(c, id)
          const relation = `${qid(table.schema)}.${qid(table.name)}`
          const keys = table.columns.filter((column) => column.primaryKey).map((column) => qid(column.name))
          const order = keys.length ? ` ORDER BY ${keys.join(', ')}` : ''
          const page = await engine.query(id, `SELECT * FROM ${relation}${order} LIMIT $1 OFFSET $2`, [MAX_ROWS, offset])
          const count = await engine.query(id, `SELECT count(*) FROM ${relation}`)
          return { columns: page.columns, rows: page.rows, total: Number(count.rows[0]?.[0] ?? 0) }
        }))
      })
    },
  }
}
