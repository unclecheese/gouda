import { tableLabel, type DatabaseCompletion, type DatabaseCompletionRequest } from '../contract.ts'
import type { CatalogTable } from './engine.ts'

type Position = DatabaseCompletionRequest['position']

// Enough for someone who knows SQL. A list offering every keyword in the dialect is one people learn to dismiss.
const KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT JOIN', 'INNER JOIN', 'ON', 'GROUP BY', 'ORDER BY', 'HAVING',
  'LIMIT', 'OFFSET', 'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'RETURNING', 'DISTINCT',
  'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS NULL', 'IS NOT NULL', 'IN', 'BETWEEN', 'LIKE', 'ILIKE',
  'COUNT(*)', 'WITH', 'UNION', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ASC', 'DESC',
]

/** The clauses after which a name is a table, with whatever of the name is typed so far. */
const TABLE_CLAUSES = /\b(from|join|into|update|table)\s+(?:[a-z_][\w$]*\.)?[\w$"]*$/i

/** `alias.` or `schema.` just before the cursor. */
const QUALIFIER = /([a-z_][\w$]*)\.\s*$/i

/** An identifier as a regex matching it whole, ignoring anything but word characters and `$`. */
const word = (identifier: string): string => `\\b${identifier.replace(/[^\w$]/g, '').replace(/\$/g, '\\$')}\\b`

/** The text on the cursor's line before the cursor. A position past the end is clamped, since it's only a keystroke racing the request. */
export function textBeforeCursor(text: string, position: Position): string {
  const lines = text.split('\n')
  const index = Math.min(Math.max(position.line, 1), lines.length) - 1
  return (lines[index] ?? '').slice(0, Math.max(position.column - 1, 0))
}

/**
 * The table a qualifier names: an alias the statement declares (`FROM orders o`, `JOIN users AS u`),
 * or else a table of that name. Null for anything else, such as a schema.
 */
export function resolveQualifier(text: string, qualifier: string, tables: readonly CatalogTable[]): CatalogTable | null {
  const lower = qualifier.toLowerCase()
  const alias = new RegExp(`\\b(?:from|join|update|into)\\s+(?:([a-z_][\\w$]*)\\.)?([a-z_][\\w$]*)(?:\\s+as)?\\s+${word(lower)}`, 'i').exec(text)
  if (alias) {
    const [, schema, name] = alias
    const match = tables.find((t) => t.name.toLowerCase() === name!.toLowerCase() && (!schema || t.schema.toLowerCase() === schema.toLowerCase()))
    if (match) return match
  }
  return tables.find((t) => t.name.toLowerCase() === lower) ?? null
}

const columnItems = (table: CatalogTable): DatabaseCompletion[] =>
  table.columns.map((column) => ({ label: column.name, kind: 'column', detail: `${column.dataType} · ${tableLabel(table)}` }))

/**
 * What to offer at `position`, checked in this order:
 * - after `alias.` or `table.`, that table's columns only; after `schema.`, that schema's tables;
 * - after FROM, JOIN, INTO, UPDATE or TABLE, the tables;
 * - otherwise the columns of the tables the statement mentions, then the tables, then keywords.
 */
export function completeSql(text: string, position: Position, tables: readonly CatalogTable[]): DatabaseCompletion[] {
  const before = textBeforeCursor(text, position)
  const qualified = QUALIFIER.exec(before)
  if (qualified) {
    const table = resolveQualifier(text, qualified[1]!, tables)
    if (table) return columnItems(table)
    const schema = qualified[1]!.toLowerCase()
    return tables.filter((t) => t.schema.toLowerCase() === schema).map((t) => ({ label: t.name, kind: 'table', detail: t.schema }))
  }

  const tableItems = tables.map((table): DatabaseCompletion => ({ label: tableLabel(table), kind: 'table', detail: `${table.columns.length} columns` }))
  if (TABLE_CLAUSES.test(before)) return tableItems

  // One item per column name, so two mentioned tables with an `id` offer it once.
  const mentioned = tables.filter((table) => new RegExp(word(table.name), 'i').test(text))
  const seen = new Set<string>()
  const columns = mentioned.flatMap(columnItems).filter((item) => !seen.has(item.label) && seen.add(item.label))
  return [...columns, ...tableItems, ...KEYWORDS.map((label): DatabaseCompletion => ({ label, kind: 'keyword' }))]
}
