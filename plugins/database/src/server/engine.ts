import pg from 'pg'
import { conflict } from '@gouda/server/http.ts'
import { MAX_ROWS, type DatabaseCell, type DatabaseColumn, type DatabaseTable } from '../contract.ts'

export type CatalogTable = DatabaseTable & { columns: DatabaseColumn[] }

export type QueryResult = { columns: string[]; rows: DatabaseCell[][]; rowCount: number | null; command: string }

type Connection = { pool: pg.Pool; database: string; catalog?: Promise<CatalogTable[]> }

type CatalogRow = { table_schema: string; table_name: string; column_name: string | null; data_type: string; is_nullable: string; is_pk: boolean }

const STATEMENT_TIMEOUT_MS = 15_000

// Any other statement may have changed the tables, so it drops the cached catalog.
const DATA_COMMANDS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE'])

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

  async disconnect(worktreeId: string): Promise<void> {
    this.#bump(worktreeId)
    await this.#retire(worktreeId)
  }

  /**
   * Runs `sql` in its own transaction under the statement timeout, and returns its last statement's
   * result with at most MAX_ROWS rows.
   */
  async query(worktreeId: string, sql: string, params: unknown[] = []): Promise<QueryResult> {
    const connection = this.#connection(worktreeId)
    const results = await this.#run(connection, sql, params)
    if (results.some((r) => r.command && !DATA_COMMANDS.has(r.command))) {
      connection.catalog = undefined
      this.#onSchemaChange(worktreeId)
    }
    const result = results.at(-1)
    const columns = result?.fields?.map((field) => field.name) ?? []
    return {
      columns,
      rows: (result?.rows ?? []).slice(0, MAX_ROWS).map((row) => columns.map((column) => cell((row as Record<string, unknown>)[column]))),
      rowCount: result?.rowCount ?? null,
      command: result?.command ?? '',
    }
  }

  /** The connection's tables and columns, read once per connection. */
  catalog(worktreeId: string): Promise<CatalogTable[]> {
    const connection = this.#connection(worktreeId)
    if (connection.catalog) return connection.catalog
    const loading = this.#run<CatalogRow>(connection, CATALOG_SQL).then((results) => catalogTables(results[0]!.rows))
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

  /** Every statement's result, in order. */
  async #run<R extends pg.QueryResultRow>(connection: Connection, sql: string, params: unknown[] = []): Promise<Array<pg.QueryResult<R>>> {
    const client = await connection.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
      const raw = (await client.query<R>(sql, params)) as pg.QueryResult<R> | Array<pg.QueryResult<R>>
      await client.query('COMMIT')
      return Array.isArray(raw) ? raw : [raw]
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
