/** A cell as the Database tool shows it: every value as text, with NULL kept distinct. */
export type DatabaseCell = string | null

export type DatabaseConnection = { database: string }

export type DatabaseTable = { schema: string; name: string }

/** Where a worktree's connection URL came from: the project's connection URL command, the worktree's `.env`, or the service's environment. */
export type DatabaseUrlSource = 'command' | 'env-file' | 'environment'

/**
 * Why connecting failed, as the refusal's body: its code and what the tool needs to say so in plain words. `detail` is
 * the driver's or command's own message. Neither the password nor the URL is ever in it.
 */
export type DatabaseRefusal =
  | { error: 'no_database' }
  | { error: 'database_unreachable'; host: string; port: number; source: DatabaseUrlSource; detail: string }
  | { error: 'database_auth'; user: string; source: DatabaseUrlSource; detail: string }
  | { error: 'database_missing'; database: string; source: DatabaseUrlSource; detail: string }
  | { error: 'database_url_failed'; source: DatabaseUrlSource; detail: string }
  | { error: 'database_error'; source: DatabaseUrlSource; detail: string }

const URL_SOURCE_LABELS: Record<DatabaseUrlSource, string> = { command: 'the connection URL command', 'env-file': '.env', environment: 'the environment' }

/** "the connection URL command", ".env" or "the environment". */
export const urlSourceLabel = (source: DatabaseUrlSource): string => URL_SOURCE_LABELS[source]

export type DatabaseColumn = { name: string; dataType: string; nullable: boolean; primaryKey: boolean }

/** A page of a table's rows, ordered by its primary key, and how many rows it has in all. */
export type DatabaseRows = { columns: string[]; rows: DatabaseCell[][]; total: number }

/** A row's primary key: each key column's value. */
export type DatabaseKey = Record<string, string>

export type DatabaseUpdate = DatabaseTable & { column: string; value: DatabaseCell; key: DatabaseKey }

/** Columns left out take their default. */
export type DatabaseInsert = DatabaseTable & { values: Record<string, DatabaseCell> }

export type DatabaseDelete = DatabaseTable & { key: DatabaseKey }

export type DatabaseWrite = { rowCount: number }

/** Payload of `database:available`, and the availability route: which live worktrees have a database to connect to. */
export type DatabaseAvailability = Record<string, boolean>

/**
 * What `query` returns: at most MAX_ROWS rows, with `rowCount` as Postgres counted them, and how long it took.
 * `truncated` says there were more rows. A single statement stops reading there, so its `rowCount` and `command` are unknown.
 */
export type DatabaseQueryResult = { columns: string[]; rows: DatabaseCell[][]; rowCount: number | null; command: string; truncated: boolean; ms: number }

/** The worktree's scratch query: the SQL console's text. */
export type DatabaseScratch = { sql: string }

/** Payload of `database:schema-changed`: a statement ran that may have changed the worktree's tables. */
export type DatabaseSchemaChanged = { worktreeId: string }

/** What the SQL editor sends for completions: its text and the cursor, with 1-based line and column. */
export type DatabaseCompletionRequest = { text: string; position: { line: number; column: number } }

export type DatabaseCompletionKind = 'keyword' | 'table' | 'column'

export type DatabaseCompletion = { label: string; kind: DatabaseCompletionKind; detail?: string }

/** What `completions` returns: at most MAX_COMPLETIONS items, and none while the worktree isn't connected. */
export type DatabaseCompletions = { items: DatabaseCompletion[] }

/** A query kept for the project under a name, with notes on what it answers. */
export type DatabaseSavedQuery = { id: string; name: string; notes: string; sql: string; createdAt: number; updatedAt: number }

/** What saving a query sends. Saving under a name the project already has overwrites that query. */
export type DatabaseSaveQuery = { name: string; notes: string; sql: string }

/** Payload of `database:saved-queries-changed`: a query in the project was saved or deleted. */
export type DatabaseSavedQueriesChanged = { projectId: string }

/** What Generate SQL sends: a description of what the query should return, and saved queries of the project to show Claude as examples. */
export type DatabaseGenerate = { prompt: string; queryIds?: string[] }

export type DatabaseGenerated = { sql: string }

export const MAX_ROWS = 500

export const MAX_COMPLETIONS = 200

export const MAX_QUERY_NAME = 80

export const MAX_QUERY_NOTES = 2000

export const MAX_QUERY_SQL = 20_000

export const MAX_SCRATCH_BYTES = 2 * 1024 * 1024

export const MAX_GENERATE_PROMPT = 4000

export const MAX_GENERATE_EXAMPLES = 10

export const tableLabel = (table: DatabaseTable): string => (table.schema === 'public' ? table.name : `${table.schema}.${table.name}`)

/** Where Generate SQL reads the schema from: the live database, a script's output, or a file in the worktree. */
export type DatabaseSchemaSource = 'live' | 'script' | 'file'

/** A project's database settings. Blank strings mean unset. */
export type DatabaseSettings = {
  urlCommand: string
  schemaSource: DatabaseSchemaSource
  schemaScript: string
  schemaFile: string
  schemaNotes: string
}

export const DEFAULT_DATABASE_SETTINGS: DatabaseSettings = { urlCommand: '', schemaSource: 'live', schemaScript: '', schemaFile: '', schemaNotes: '' }
