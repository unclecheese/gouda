import type { DatabaseTable } from './contract.ts'

/** A Postgres identifier, double-quoted so any name is safe to splice into SQL. */
export const qid = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`

/** A table's schema-qualified, quoted name. */
export const relation = (table: DatabaseTable): string => `${qid(table.schema)}.${qid(table.name)}`
