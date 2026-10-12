// `database:query` and `database:generate`, the step kinds this plugin adds to workflows. Both read
// through the Database tool's engine, in a read-only transaction and under a lower row cap, because a
// step's rows end up in the next step's prompt.
import { cancelledOutcome, type StepField, type StepHandlerContext, type StepHandlerOutcome, type StepKindContribution, type StepValidator } from '@gouda/plugin-workflows/contract.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ClaudeGenerator } from '@gouda/server/claude.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import type { WorktreeStore } from '@gouda/server/worktrees.ts'
import { connectionUrl } from './connection-url.ts'
import { errorMessage, SYNTAX_ERROR, type DatabaseEngine } from './engine.ts'
import { stripSqlFences, systemPrompt } from './generate.ts'
import { connectRefusal } from './refusal.ts'
import { readSchema } from './schema.ts'
import type { DatabaseStore } from './store.ts'

export const MAX_STEP_ROWS = 200

type QueryConfig = { savedQuery?: unknown; sql?: unknown; maxRows?: unknown }
type GenerateConfig = { prompt?: unknown; maxRows?: unknown }

export type DatabaseStepServices = {
  worktrees: WorktreeStore
  engine: DatabaseEngine
  store: DatabaseStore
  env: NodeJS.ProcessEnv
  processes: ProcessRegistry
  generate: ClaudeGenerator
}

const MAX_ROWS_FIELD: StepField = { id: 'maxRows', label: 'Row cap', type: 'number', min: 1, max: MAX_STEP_ROWS, hint: `Defaults to ${MAX_STEP_ROWS}, which is also the ceiling.` }

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const validateQuery: StepValidator = (step, { label }) => {
  const config = (step.with ?? {}) as QueryConfig
  const saved = text(config.savedQuery)
  const sql = text(config.sql)
  if (saved && sql) return [`${label} sets both a saved query and SQL; keep one`]
  if (!saved && !sql) return [`${label} needs either a saved query or SQL`]
  return []
}

const rowCap = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.min(Math.floor(value), MAX_STEP_ROWS)) : MAX_STEP_ROWS

/** A failure as the step reports it. Several statements in one step get a sentence of their own. */
const messageOf = (error: unknown): string => {
  const first = error instanceof AggregateError ? error.errors[0] : error
  if ((first as { code?: string } | undefined)?.code === SYNTAX_ERROR && /multiple commands/.test(String((first as Error).message))) return 'A query step runs one statement.'
  return errorMessage(error)
}

type Ready = { services: DatabaseStepServices; worktree: Worktree }

/** The plugin's services and the run's worktree, or why the step can't reach them. */
function ready(services: () => DatabaseStepServices | null, ctx: StepHandlerContext): { ok: true; target: Ready } | { ok: false; error: string } {
  const current = services()
  if (!current) return { ok: false, error: 'The database plugin has not started.' }
  try {
    return { ok: true, target: { services: current, worktree: current.worktrees.get(ctx.run.worktreeId) } }
  } catch {
    return { ok: false, error: 'The run has no worktree to query.' }
  }
}

/** A step has no tool to have pressed Connect in, so it opens the worktree's pool when there isn't one. */
async function connect({ services, worktree }: Ready): Promise<void> {
  if (services.engine.connected(worktree.id)) return
  const target = await connectionUrl(worktree, services.env, services.store.settings(worktree.projectId).urlCommand, services.processes)
  await services.engine.connect(worktree.id, target.url).catch((error: unknown) => {
    throw connectRefusal(error, target)
  })
}

/** Runs `sql` read-only and hands on at most the step's row cap. A failure keeps the SQL, so the step shows what it tried. */
async function readRows(target: Ready, ctx: StepHandlerContext, sql: string): Promise<StepHandlerOutcome> {
  const config = (ctx.def.with ?? {}) as QueryConfig
  let result
  try {
    await connect(target)
    result = await target.services.engine.query(target.worktree.id, sql, [], { readOnly: true })
  } catch (error) {
    if (ctx.signal.aborted) return cancelledOutcome
    return { status: 'failed', error: messageOf(error), structured: { sql } }
  }
  if (ctx.signal.aborted) return cancelledOutcome
  const max = rowCap(config.maxRows)
  const rows = result.rows.slice(0, max)
  ctx.emit({ at: Date.now(), event: { type: 'rows', count: rows.length } })
  const structured = { sql, columns: result.columns, rows, rowCount: result.rowCount, truncated: result.truncated || result.rows.length > max }
  return { status: 'done', structured, handoff: JSON.stringify(structured, null, 2) }
}

/** `database:query`: a saved query or SQL, run against the worktree's database. `services` is null until the plugin inits. */
export function queryStep(services: () => DatabaseStepServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Run a query',
      description: 'Run a saved query or SQL against the worktree’s database and hand the rows on.',
      icon: 'database',
      body: 'query',
      fields: [
        { id: 'savedQuery', label: 'Saved query', type: 'text', hint: 'The name of one of the project’s saved queries. One of a saved query and SQL, not both.' },
        { id: 'sql', label: 'SQL', type: 'textarea', templates: true, placeholder: 'SELECT count(*) FROM orders' },
        MAX_ROWS_FIELD,
      ],
      output: { description: 'The SQL, the columns, the rows, how many there were, and whether the cap cut them.' },
    },
    validate: validateQuery,
    handler: async (ctx) => {
      const readiness = ready(services, ctx)
      if (!readiness.ok) return { status: 'failed', error: readiness.error }
      const { target } = readiness
      const config = (ctx.def.with ?? {}) as QueryConfig
      const name = text(config.savedQuery)
      if (!name) return readRows(target, ctx, text(config.sql))
      const saved = target.services.store.savedQueries(target.worktree.projectId).find((query) => query.name === name)
      if (!saved) return { status: 'failed', error: `This project has no saved query called '${name}'.` }
      return readRows(target, ctx, saved.sql)
    },
  }
}

/** `database:generate`: describe the query in words, have Claude write the SQL, then run it. */
export function generateStep(services: () => DatabaseStepServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Generate and run a query',
      description: 'Describe the query in words, let Claude write the SQL, then run it against the worktree’s database.',
      icon: 'database',
      body: 'query',
      fields: [
        { id: 'prompt', label: 'Prompt', type: 'prompt', required: true, placeholder: 'the ten most recent orders with the customer’s email' },
        MAX_ROWS_FIELD,
      ],
      output: { description: 'The SQL Claude wrote, and the rows it returned.' },
    },
    handler: async (ctx) => {
      const readiness = ready(services, ctx)
      if (!readiness.ok) return { status: 'failed', error: readiness.error }
      const { target } = readiness
      const { services: { store, env, engine, generate, processes }, worktree } = target
      const settings = store.settings(worktree.projectId)
      let schema: string
      try {
        await connect(target)
        schema = await readSchema(settings, worktree, env, () => engine.catalog(worktree.id), processes)
      } catch (error) {
        return { status: 'failed', error: `The database schema could not be read: ${messageOf(error)}` }
      }
      ctx.emit({ at: Date.now(), event: { type: 'progress', text: 'Writing the SQL' } })
      let reply: string
      try {
        reply = (await generate({ system: systemPrompt(schema, settings.schemaNotes, []), prompt: text((ctx.def.with as GenerateConfig | undefined)?.prompt), cwd: worktree.path, signal: ctx.signal })).text
      } catch (error) {
        if (ctx.signal.aborted) return cancelledOutcome
        return { status: 'failed', error: `Claude couldn't write the SQL: ${messageOf(error)}` }
      }
      const sql = stripSqlFences(reply)
      if (!sql) return { status: 'failed', error: "Claude didn't return any SQL." }
      return readRows(target, ctx, sql)
    },
  }
}
