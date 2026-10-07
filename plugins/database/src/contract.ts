/** A cell as the Database tool shows it: every value as text, with NULL kept distinct. */
export type DatabaseCell = string | null

export type DatabaseConnection = { database: string }

export type DatabaseTable = { schema: string; name: string }

export type DatabaseColumn = { name: string; dataType: string; nullable: boolean; primaryKey: boolean }

/** A page of a table's rows, ordered by its primary key, and how many rows it has in all. */
export type DatabaseRows = { columns: string[]; rows: DatabaseCell[][]; total: number }

/** Payload of `database:available`, and the availability route: which live worktrees have a database to connect to. */
export type DatabaseAvailability = Record<string, boolean>

/** What `query` returns: at most MAX_ROWS rows, with `rowCount` as Postgres counted them, and how long it took. */
export type DatabaseQueryResult = { columns: string[]; rows: DatabaseCell[][]; rowCount: number | null; command: string; ms: number }

/** The worktree's scratch query: the SQL console's text. */
export type DatabaseScratch = { sql: string }

/** Payload of `database:schema-changed`: a statement ran that may have changed the worktree's tables. */
export type DatabaseSchemaChanged = { worktreeId: string }

export const MAX_ROWS = 500

export const MAX_SCRATCH_BYTES = 2 * 1024 * 1024

export const tableLabel = (table: DatabaseTable): string => (table.schema === 'public' ? table.name : `${table.schema}.${table.name}`)
