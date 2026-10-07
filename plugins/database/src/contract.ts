/** A cell as the Database tool shows it: every value as text, with NULL kept distinct. */
export type DatabaseCell = string | null

export type DatabaseConnection = { database: string }

export type DatabaseTable = { schema: string; name: string }

export type DatabaseColumn = { name: string; dataType: string; nullable: boolean; primaryKey: boolean }

/** A page of a table's rows, ordered by its primary key, and how many rows it has in all. */
export type DatabaseRows = { columns: string[]; rows: DatabaseCell[][]; total: number }

/** Payload of `database:available`, and the availability route: which live worktrees have a database to connect to. */
export type DatabaseAvailability = Record<string, boolean>

export const MAX_ROWS = 500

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
