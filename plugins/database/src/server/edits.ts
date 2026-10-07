import { badRequest, conflict } from '@gouda/server/http.ts'
import type { DatabaseCell, DatabaseKey } from '../contract.ts'
import type { CatalogTable } from './engine.ts'

export type Statement = { sql: string; params: DatabaseCell[] }

export const qid = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`

const relation = (table: CatalogTable): string => `${qid(table.schema)}.${qid(table.name)}`

const isCell = (value: unknown): value is DatabaseCell => value === null || typeof value === 'string'

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** The table's primary key columns. Row edits need one, so that every edit names exactly one row. */
export function primaryKey(table: CatalogTable): string[] {
  const keys = table.columns.filter((column) => column.primaryKey).map((column) => column.name)
  if (!keys.length) throw conflict('no_primary_key', "This table has no primary key, so its rows can't be edited here.")
  return keys
}

export function column(table: CatalogTable, name: unknown): string {
  if (typeof name !== 'string' || !table.columns.some((c) => c.name === name)) {
    throw badRequest('unknown_column', `${table.schema}.${table.name} has no column ${String(name)}.`)
  }
  return name
}

export function cellOf(value: unknown): DatabaseCell {
  if (!isCell(value)) throw badRequest('bad_request', 'A value is text or null.')
  return value
}

/** A key naming every primary key column, and nothing else, each with a value. */
export function keyOf(table: CatalogTable, raw: unknown): DatabaseKey {
  const columns = primaryKey(table)
  const given = isRecord(raw) ? raw : {}
  const names = Object.keys(given)
  const complete = names.length === columns.length && columns.every((name) => typeof given[name] === 'string')
  if (!complete) throw badRequest('bad_key', `Name the row by its primary key: ${columns.join(', ')}.`)
  return given as DatabaseKey
}

export function valuesOf(table: CatalogTable, raw: unknown): Record<string, DatabaseCell> {
  if (!isRecord(raw)) throw badRequest('bad_request', 'Give the values to insert.')
  return Object.fromEntries(Object.entries(raw).map(([name, value]) => [column(table, name), cellOf(value)]))
}

const where = (key: DatabaseKey, from: number): string =>
  Object.keys(key).map((name, i) => `${qid(name)} = $${from + i}`).join(' AND ')

export function updateStatement(table: CatalogTable, name: string, value: DatabaseCell, key: DatabaseKey): Statement {
  return { sql: `UPDATE ${relation(table)} SET ${qid(name)} = $1 WHERE ${where(key, 2)}`, params: [value, ...Object.values(key)] }
}

export function insertStatement(table: CatalogTable, values: Record<string, DatabaseCell>): Statement {
  const names = Object.keys(values)
  if (!names.length) return { sql: `INSERT INTO ${relation(table)} DEFAULT VALUES`, params: [] }
  const placeholders = names.map((_, i) => `$${i + 1}`).join(', ')
  return { sql: `INSERT INTO ${relation(table)} (${names.map(qid).join(', ')}) VALUES (${placeholders})`, params: Object.values(values) }
}

export function deleteStatement(table: CatalogTable, key: DatabaseKey): Statement {
  return { sql: `DELETE FROM ${relation(table)} WHERE ${where(key, 1)}`, params: Object.values(key) }
}
