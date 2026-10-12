import { readFile } from 'node:fs/promises'
import { resolveInRoot } from '@gouda/plugin-editor/server/confine.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import type { DatabaseSettings } from '../contract.ts'
import { qid, relation } from '../sql.ts'
import { runCommand, stripAnsi } from './command.ts'
import type { CatalogTable } from './engine.ts'

const SCHEMA_MAX_CHARS = 80_000
const SCRIPT_TIMEOUT_MS = 15_000
const SCRIPT_MAX_OUTPUT = 4 << 20

const unavailable = (message: string) => new HttpError(422, 'db_schema_unavailable', message)

/** CREATE TABLE-like text for Claude to read, not to run. */
const formatSchema = (tables: readonly CatalogTable[]): string =>
  tables
    .map((table) => {
      const columns = table.columns.map((c) => `  ${qid(c.name)} ${c.dataType}${c.nullable ? '' : ' NOT NULL'}${c.primaryKey ? ', -- PK' : ','}`)
      return `CREATE TABLE ${relation(table)} (\n${columns.join('\n')}\n);`
    })
    .join('\n\n')

const capped = (text: string): string => (text.length <= SCHEMA_MAX_CHARS ? text : `${text.slice(0, SCHEMA_MAX_CHARS)}\n-- (schema truncated)`)

async function scriptSchema(script: string, worktree: Worktree, env: NodeJS.ProcessEnv, processes?: ProcessRegistry): Promise<string> {
  if (!script.trim()) throw unavailable('Set a schema script in Project settings.')
  const result = await runCommand(script, worktree.path, env, { timeoutMs: SCRIPT_TIMEOUT_MS, maxOutput: SCRIPT_MAX_OUTPUT }, processes)
  if ('stdout' in result) return stripAnsi(result.stdout).trim()
  if (result.error === 'exit') throw unavailable(`The schema script exited with status ${result.code}.`)
  if (result.error === 'timeout') throw unavailable(`The schema script took longer than ${SCRIPT_TIMEOUT_MS / 1000}s.`)
  if (result.error === 'too_large') throw unavailable('The schema script printed more than 4 MiB.')
  throw unavailable("The schema script couldn't start.")
}

async function fileSchema(file: string, worktree: Worktree): Promise<string> {
  if (!file.trim()) throw unavailable('Set a schema file in Project settings.')
  const path = resolveInRoot(worktree.path, file.trim())
  if (!path) throw unavailable("The schema file isn't inside the worktree.")
  try {
    return (await readFile(path, 'utf8')).trim()
  } catch {
    throw unavailable(`Couldn't read the schema file ${file.trim()}.`)
  }
}

async function liveSchema(catalog: () => Promise<CatalogTable[]>): Promise<string> {
  let tables: CatalogTable[]
  try {
    tables = await catalog()
  } catch (error) {
    throw unavailable(error instanceof Error && error.message ? error.message : 'The database refused to list its tables.')
  }
  if (!tables.length) throw unavailable('The database has no tables.')
  return formatSchema(tables)
}

/** The schema text Generate SQL sends, from the project's schema source and capped at 80,000 characters. Unavailable is a 422 saying why. */
export async function readSchema(
  settings: DatabaseSettings,
  worktree: Worktree,
  env: NodeJS.ProcessEnv,
  catalog: () => Promise<CatalogTable[]>,
  processes?: ProcessRegistry,
): Promise<string> {
  const text =
    settings.schemaSource === 'script' ? await scriptSchema(settings.schemaScript, worktree, env, processes)
    : settings.schemaSource === 'file' ? await fileSchema(settings.schemaFile, worktree)
    : await liveSchema(catalog)
  if (!text) throw unavailable(settings.schemaSource === 'script' ? 'The schema script printed nothing.' : 'The schema file is empty.')
  return capped(text)
}
