import pg from 'pg'
import Cursor from 'pg-cursor'
import { conflict } from '@gouda/server/http.ts'
import { MAX_ROWS, type DatabaseCell, type DatabaseColumn, type DatabaseTable } from '../contract.ts'

export type CatalogTable = DatabaseTable & { columns: DatabaseColumn[] }

export type QueryResult = { columns: string[]; rows: DatabaseCell[][]; rowCount: number | null; command: string; truncated: boolean }

type Connection = { pool: pg.Pool; database: string; catalog?: Promise<CatalogTable[]> }

type CatalogRow = { table_schema: string; table_name: string; column_name: string | null; data_type: string; is_nullable: string; is_pk: boolean }

const STATEMENT_TIMEOUT_MS = 15_000

// Any other statement may have changed the tables, so it drops the cached catalog.
const DATA_COMMANDS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE'])

// Comments, string literals and dollar-quoted bodies, which can't start a statement or hold its INTO.
const NOT_CODE = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/g
const DDL_START = /^\s*(CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE|IMPORT)\b/i
const SELECT_INTO = /(?<!\b(INSERT|MERGE)\s+)\bINTO\b/i

// Postgres's error for several statements in an extended-protocol query, and for any other syntax error.
export const SYNTAX_ERROR = '42601'

/** A driver or server failure as one sentence; a refused connection arrives as several. */
export function errorMessage(error: unknown): string {
  const first = error instanceof AggregateError ? error.errors[0] : error
  const message = first instanceof Error ? first.message || (first as { code?: string }).code : String(first)
  return message || 'The database refused the request.'
}

type Read = { fields: Array<{ name: string }>; rows: unknown[][]; rowCount: number | null; command: string; truncated: boolean }

// information_schema decides which tables and columns are visible; pg_index marks the primary key columns.
const CATALOG_SQL = `SELECT t.table_schema, t.table_name, c.column_name, c.data_type, c.is_nullable,
  EXISTS (SELECT 1 FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE i.indrelid = pg_catalog.to_regclass(format('%I.%I', t.table_schema, t.table_name))
      AND i.indisprimary AND a.attname = c.column_name) AS is_pk
  FROM information_schema.tables t
  LEFT JOIN information_schema.columns c ON c.table_schema = t.table_schema AND c.table_name = t.table_name
  WHERE t.table_type = 'BASE TABLE' AND t.table_schema NOT IN ('pg_catalog', 'information_schema')
  ORDER BY t.table_schema, t.table_name, c.ordinal_position`

export const cell = (value: unknown): DatabaseCell => {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/**
 * Whether `sql` may have made or dropped a table even though every statement reported a data command,
 * as `CREATE TABLE … AS` and `SELECT … INTO` do. Errs towards yes.
 */
export const mayChangeSchema = (sql: string): boolean => {
  const code = sql.replace(NOT_CODE, ' ')
  return SELECT_INTO.test(code) || code.split(';').some((statement) => DDL_START.test(statement))
}

const capped = (read: Read): Read => (read.rows.length > MAX_ROWS ? { ...read, rows: read.rows.slice(0, MAX_ROWS), truncated: true } : read)

/** One statement through a cursor that fetches one row past the cap, so a huge result is never read. */
async function readCursor(client: pg.PoolClient, sql: string, params: unknown[]): Promise<Read> {
  const cursor = client.query(new Cursor(sql, params, { rowMode: 'array' }))
  try {
    const { rows, result } = await new Promise<{ rows: unknown[][]; result: pg.QueryResult }>((resolve, reject) =>
      cursor.read(MAX_ROWS + 1, (error, rows, result) => (error ? reject(error) : resolve({ rows, result }))),
    )
    const truncated = rows.length > MAX_ROWS
    return capped({ fields: result.fields ?? [], rows, rowCount: truncated ? null : (result.rowCount ?? null), command: truncated ? '' : (result.command ?? ''), truncated })
  } finally {
    await cursor.close()
  }
}

/** Several statements in one go, keeping at most one row past the cap of each statement's result. */
async function readScript(client: pg.PoolClient, sql: string): Promise<Read[]> {
  const config: pg.QueryArrayConfig = { text: sql, rowMode: 'array' }
  const query = new pg.Query<unknown[]>(config)
  const kept = new Map<pg.QueryResult | undefined, unknown[][]>()
  query.on('row', (row, result) => {
    const rows = kept.get(result) ?? []
    if (rows.length <= MAX_ROWS) rows.push(row)
    kept.set(result, rows)
  })
  const results = await new Promise<pg.QueryResult | pg.QueryResult[]>((resolve, reject) => {
    query.on('end', resolve)
    query.on('error', reject)
    client.query(query)
  })
  return (Array.isArray(results) ? results : [results]).map((result) =>
    capped({ fields: result.fields ?? [], rows: kept.get(result) ?? [], rowCount: result.rowCount ?? null, command: result.command ?? '', truncated: false }),
  )
}

const catalogTables = (rows: CatalogRow[]): CatalogTable[] => {
  const tables: CatalogTable[] = []
  for (const row of rows) {
    let table = tables.at(-1)
    if (!table || table.schema !== row.table_schema || table.name !== row.table_name) {
      table = { schema: row.table_schema, name: row.table_name, columns: [] }
      tables.push(table)
    }
    if (row.column_name !== null) {
      table.columns.push({ name: row.column_name, dataType: row.data_type, nullable: row.is_nullable === 'YES', primaryKey: row.is_pk })
    }
  }
  return tables
}

/** One `pg` pool per worktree. The connection URL is handed in on connect and kept only inside the pool. */
export class DatabaseEngine {
  readonly #connections = new Map<string, Connection>()
  /** Bumped by every connect and disconnect, so a connect that loses a race closes its pool instead of installing it. */
  readonly #generations = new Map<string, number>()
  readonly #onSchemaChange: (worktreeId: string) => void

  constructor(options: { onSchemaChange?: (worktreeId: string) => void } = {}) {
    this.#onSchemaChange = options.onSchemaChange ?? (() => {})
  }

  async connect(worktreeId: string, url: string): Promise<{ database: string }> {
    const generation = this.#bump(worktreeId)
    void this.#retire(worktreeId)
    const pool = new pg.Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 8_000 })
    pool.on('error', () => {})
    try {
      const { rows } = await pool.query<{ database: string }>('SELECT current_database() AS database')
      if (this.#generations.get(worktreeId) !== generation) throw conflict('connection_superseded', 'The connection was replaced or closed while it opened.')
      void this.#retire(worktreeId)
      const database = rows[0]?.database ?? ''
      this.#connections.set(worktreeId, { pool, database })
      return { database }
    } catch (error) {
      void pool.end().catch(() => {})
      throw error
    }
  }

  connected(worktreeId: string): boolean {
    return this.#connections.has(worktreeId)
  }

  async disconnect(worktreeId: string): Promise<void> {
    this.#bump(worktreeId)
    await this.#retire(worktreeId)
  }

  /**
   * Runs `sql` in its own transaction under the statement timeout, and returns its last statement's
   * result with at most MAX_ROWS rows. A single statement goes through a cursor; Postgres refuses
   * several that way, so a script runs again as a simple query.
   *
   * `readOnly` runs one statement in a read-only transaction and never falls back to a script, because
   * a script could end that transaction and write after it.
   */
  async query(worktreeId: string, sql: string, params: unknown[] = [], options: { readOnly?: boolean } = {}): Promise<QueryResult> {
    const connection = this.#connection(worktreeId)
    const readOnly = options.readOnly ?? false
    let results: Read[]
    try {
      results = [await this.#transaction(connection, (client) => readCursor(client, sql, params), readOnly)]
    } catch (error) {
      if (readOnly || params.length || (error as { code?: string }).code !== SYNTAX_ERROR) throw error
      results = await this.#transaction(connection, (client) => readScript(client, sql))
    }
    if (results.some((r) => r.command && !DATA_COMMANDS.has(r.command)) || mayChangeSchema(sql)) {
      connection.catalog = undefined
      this.#onSchemaChange(worktreeId)
    }
    const result = results.at(-1)!
    return {
      columns: result.fields.map((field) => field.name),
      rows: result.rows.map((row) => row.map(cell)),
      rowCount: result.rowCount,
      command: result.command,
      truncated: result.truncated,
    }
  }

  /** The connection's tables and columns, read once per connection. */
  catalog(worktreeId: string): Promise<CatalogTable[]> {
    const connection = this.#connection(worktreeId)
    if (connection.catalog) return connection.catalog
    const loading = this.#transaction(connection, (client) => client.query<CatalogRow>(CATALOG_SQL)).then((result) => catalogTables(result.rows))
    connection.catalog = loading
    loading.catch(() => {
      if (connection.catalog === loading) connection.catalog = undefined
    })
    return loading
  }

  async close(): Promise<void> {
    await Promise.all([...this.#connections.keys()].map((id) => this.disconnect(id)))
  }

  #connection(worktreeId: string): Connection {
    const connection = this.#connections.get(worktreeId)
    if (!connection) throw conflict('not_connected', 'Not connected to the database.')
    return connection
  }

  /** `work` in its own transaction under the statement timeout. */
  async #transaction<T>(connection: Connection, work: (client: pg.PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const client = await connection.pool.connect()
    try {
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN')
      await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  #bump(worktreeId: string): number {
    const next = (this.#generations.get(worktreeId) ?? 0) + 1
    this.#generations.set(worktreeId, next)
    return next
  }

  async #retire(worktreeId: string): Promise<void> {
    const connection = this.#connections.get(worktreeId)
    if (!connection) return
    this.#connections.delete(worktreeId)
    await connection.pool.end().catch(() => {})
  }
}
