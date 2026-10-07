import type { Context } from 'hono'
import type { WorkflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { badRequest, conflict, HttpError, notFound } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import {
  MAX_COMPLETIONS,
  MAX_ROWS,
  MAX_SCRATCH_BYTES,
  type DatabaseAvailability,
  type DatabaseColumn,
  type DatabaseCompletions,
  type DatabaseConnection,
  type DatabaseGenerated,
  type DatabaseQueryResult,
  type DatabaseRows,
  type DatabaseSavedQueriesChanged,
  type DatabaseSavedQuery,
  type DatabaseSchemaChanged,
  type DatabaseScratch,
  type DatabaseSettings,
  type DatabaseTable,
  type DatabaseWrite,
} from '../contract.ts'
import { qid, relation } from '../sql.ts'
import { completeSql } from './completions.ts'
import { connectionUrl, hasConnectionSource } from './connection-url.ts'
import { cellOf, column, deleteStatement, insertStatement, keyOf, primaryKey, updateStatement, valuesOf, type Statement } from './edits.ts'
import { DatabaseEngine, type CatalogTable } from './engine.ts'
import { claudeSqlGenerator, generateInput, stripSqlFences, systemPrompt, type SqlGenerator } from './generate.ts'
import { readSchema } from './schema.ts'
import { DatabaseStore, patchSettings, saveQueryInput } from './store.ts'
import { generateStep, queryStep, type DatabaseStepServices } from './workflow-steps.ts'

const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
  const body = await c.req.json().catch(() => null)
  return body && typeof body === 'object' ? body : {}
}

/** Driver and server failures reach the tool as 422s carrying Postgres's own message. */
function toHttpError(error: unknown): never {
  if (error instanceof HttpError) throw error
  const first = error instanceof AggregateError ? error.errors[0] : error
  const message = first instanceof Error ? first.message || (first as { code?: string }).code : String(first)
  throw new HttpError(422, 'database_error', message || 'The database refused the request.')
}

const tooLarge = (sql: string): boolean => Buffer.byteLength(sql) > MAX_SCRATCH_BYTES

const isPosition = (value: unknown): value is { line: number; column: number } => {
  const { line, column } = (value ?? {}) as Record<string, unknown>
  return Number.isInteger(line) && Number.isInteger(column) && (line as number) >= 1 && (column as number) >= 1
}

const run = <T>(work: () => Promise<T>): Promise<T> => work().catch(toHttpError)

export type DatabasePluginOptions = {
  /** Replaces the Claude call behind Generate SQL, for tests. */
  generate?: SqlGenerator
  /** Where `database:query` and `database:generate` are offered as workflow steps. */
  workflows?: Pick<WorkflowsPlugin, 'register'>
}

export function databasePlugin(options: DatabasePluginOptions = {}): ServerPlugin {
  let stepServices: DatabaseStepServices | null = null
  options.workflows?.register('database:query', queryStep(() => stepServices))
  options.workflows?.register('database:generate', generateStep(() => stepServices))
  return {
    id: 'database',
    init(ctx) {
      const generate = options.generate ?? claudeSqlGenerator(ctx.env, () => ctx.settings.get().claudePath)
      const store = new DatabaseStore(ctx.dataDir)
      const engine = new DatabaseEngine({
        onSchemaChange: (worktreeId) => ctx.events.publish('database:schema-changed', { worktreeId } satisfies DatabaseSchemaChanged),
      })
      stepServices = { worktrees: ctx.worktrees, engine, store, env: ctx.env, generate }
      ctx.onClose(async () => {
        await engine.close()
        store.close()
      })
      ctx.onArchive((worktree) => engine.disconnect(worktree.id))
      ctx.onDelete(async (worktree) => {
        await engine.disconnect(worktree.id)
        store.forgetWorktree(worktree.id)
      })
      ctx.onRemoveProject((project) => store.forgetProject(project.id))

      const urlCommand = (worktree: Worktree) => store.settings(worktree.projectId).urlCommand

      const availability = async (): Promise<DatabaseAvailability> => {
        const live = ctx.worktrees.list().filter((w) => w.archivedAt == null)
        return Object.fromEntries(await Promise.all(live.map(async (w) => [w.id, await hasConnectionSource(w, ctx.env, urlCommand(w))] as const)))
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

      const findTable = async (worktreeId: string, schema: unknown, name: unknown) => {
        if (typeof schema !== 'string' || typeof name !== 'string' || !schema || !name) throw badRequest('bad_request', 'Both schema and name are required.')
        const table = (await engine.catalog(worktreeId)).find((t) => t.schema === schema && t.name === name)
        if (!table) throw new HttpError(404, 'unknown_table', `There's no table ${schema}.${name}.`)
        return table
      }
      const tableOf = (c: Context, worktreeId: string) => findTable(worktreeId, c.req.query('schema'), c.req.query('name'))

      /** A row edit: one statement on a catalog table with a primary key. An update or delete that matches no row is a 404. */
      const edit = (route: string, build: (table: CatalogTable, body: Record<string, unknown>) => Statement, needsRow: boolean) =>
        ctx.app.post(`/v1/worktrees/:id/database/${route}`, async (c) => {
          const { id } = ctx.worktrees.get(c.req.param('id'))
          const body = await bodyOf(c)
          return c.json(await run(async (): Promise<DatabaseWrite> => {
            const table = await findTable(id, body.schema, body.name)
            primaryKey(table)
            const { sql, params } = build(table, body)
            const { rowCount } = await engine.query(id, sql, params)
            if (needsRow && !rowCount) throw new HttpError(404, 'row_not_found', 'That row is no longer in the table.')
            return { rowCount: rowCount ?? 0 }
          }))
        })

      const { app } = ctx
      edit('update', (table, body) => updateStatement(table, column(table, body.column), cellOf(body.value), keyOf(table, body.key)), true)
      edit('insert', (table, body) => insertStatement(table, valuesOf(table, body.values)), false)
      edit('delete', (table, body) => deleteStatement(table, keyOf(table, body.key)), true)
      app.get('/v1/database/available', async (c) => {
        const list = await availability()
        published = JSON.stringify(list)
        return c.json(list)
      })
      app.get('/v1/projects/:id/database/settings', (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        return c.json(store.settings(id) satisfies DatabaseSettings)
      })
      app.patch('/v1/projects/:id/database/settings', async (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        const next = patchSettings(store.settings(id), await c.req.json())
        store.writeSettings(id, next)
        void publishAvailability()
        return c.json(next satisfies DatabaseSettings)
      })
      app.post('/v1/worktrees/:id/database/connect', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const url = await connectionUrl(worktree, ctx.env, urlCommand(worktree))
        if (!url) throw conflict('no_database', "No database found. Set a connection URL command in Project settings, or add DATABASE_URL to the worktree's .env.")
        return c.json((await run(() => engine.connect(worktree.id, url))) satisfies DatabaseConnection)
      })
      app.post('/v1/worktrees/:id/database/disconnect', async (c) => {
        await engine.disconnect(ctx.worktrees.get(c.req.param('id')).id)
        return c.json({ ok: true })
      })
      app.post('/v1/worktrees/:id/database/query', async (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        const { sql } = await bodyOf(c)
        if (typeof sql !== 'string' || !sql.trim()) throw badRequest('invalid_query', 'Write some SQL to run.')
        if (tooLarge(sql)) throw new HttpError(413, 'query_too_large', 'The query is over 2 MiB.')
        const started = performance.now()
        const result = await run(() => engine.query(id, sql))
        return c.json({ ...result, ms: Math.round(performance.now() - started) } satisfies DatabaseQueryResult)
      })
      app.get('/v1/worktrees/:id/database/scratch', (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        return c.json({ sql: store.scratch(id) } satisfies DatabaseScratch)
      })
      app.put('/v1/worktrees/:id/database/scratch', async (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        const { sql } = await bodyOf(c)
        if (typeof sql !== 'string') throw badRequest('invalid_scratch', 'The scratch query is text.')
        if (tooLarge(sql)) throw new HttpError(413, 'scratch_too_large', 'The query is over 2 MiB, so it was not saved.')
        store.writeScratch(id, sql)
        return c.json({ ok: true })
      })
      app.post('/v1/worktrees/:id/database/completions', async (c) => {
        const { id } = ctx.worktrees.get(c.req.param('id'))
        const { text, position } = await bodyOf(c)
        if (typeof text !== 'string' || !isPosition(position)) throw badRequest('invalid_completion_request', 'Completions need the text and a 1-based line and column.')
        if (tooLarge(text)) throw new HttpError(413, 'query_too_large', 'The query is over 2 MiB.')
        let tables: CatalogTable[]
        try {
          tables = await engine.catalog(id)
        } catch {
          // Typing before the tool has connected is normal, so no catalog means no items rather than an error.
          return c.json({ items: [] } satisfies DatabaseCompletions)
        }
        return c.json({ items: completeSql(text, position, tables).slice(0, MAX_COMPLETIONS) } satisfies DatabaseCompletions)
      })
      const savedQueriesChanged = (projectId: string) =>
        ctx.events.publish('database:saved-queries-changed', { projectId } satisfies DatabaseSavedQueriesChanged)
      app.get('/v1/worktrees/:id/database/queries', (c) => {
        const { projectId } = ctx.worktrees.get(c.req.param('id'))
        return c.json(store.savedQueries(projectId) satisfies DatabaseSavedQuery[])
      })
      app.post('/v1/worktrees/:id/database/queries', async (c) => {
        const { projectId } = ctx.worktrees.get(c.req.param('id'))
        const saved = store.saveQuery(projectId, saveQueryInput(await bodyOf(c)))
        savedQueriesChanged(projectId)
        return c.json(saved satisfies DatabaseSavedQuery)
      })
      app.delete('/v1/worktrees/:id/database/queries/:queryId', (c) => {
        const { projectId } = ctx.worktrees.get(c.req.param('id'))
        if (!store.deleteSavedQuery(projectId, c.req.param('queryId'))) throw notFound('Saved query')
        savedQueriesChanged(projectId)
        return c.body(null, 204)
      })
      app.post('/v1/worktrees/:id/database/generate', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        const { prompt, queryIds } = generateInput(await bodyOf(c))
        const settings = store.settings(worktree.projectId)
        const schema = await readSchema(settings, worktree, ctx.env, () => engine.catalog(worktree.id))
        const examples = store.savedQueries(worktree.projectId).filter((q) => queryIds.includes(q.id))
        let reply: string
        try {
          reply = await generate({ system: systemPrompt(schema, settings.schemaNotes, examples), prompt, cwd: worktree.path })
        } catch (error) {
          throw new HttpError(502, 'generate_failed', error instanceof Error && error.message ? error.message : "Claude couldn't answer.")
        }
        const sql = stripSqlFences(reply)
        if (!sql) throw new HttpError(502, 'generate_failed', "Claude didn't return any SQL.")
        return c.json({ sql } satisfies DatabaseGenerated)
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
          const keys = table.columns.filter((column) => column.primaryKey).map((column) => qid(column.name))
          const order = keys.length ? ` ORDER BY ${keys.join(', ')}` : ''
          const page = await engine.query(id, `SELECT * FROM ${relation(table)}${order} LIMIT $1 OFFSET $2`, [MAX_ROWS, offset])
          const count = await engine.query(id, `SELECT count(*) FROM ${relation(table)}`)
          return { columns: page.columns, rows: page.rows, total: Number(count.rows[0]?.[0] ?? 0) }
        }))
      })
    },
  }
}
