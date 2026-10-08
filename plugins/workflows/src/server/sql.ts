// What the store and its ledgers share: reading usage columns, writing patches, and walking the run tree.
import type { Usage } from '@gouda/protocol/domain.ts'
import type { Row } from '@gouda/server/db.ts'

export type Columns<P> = Record<keyof P, [string, (value: unknown) => unknown]>

export const toUsage = (row: Row): Usage => ({
  inputTokens: row.input_tokens as number,
  cacheReadTokens: row.cache_read_tokens as number,
  outputTokens: row.output_tokens as number,
  costUsd: row.cost_usd as number,
  turns: row.turns as number,
})

/** The SET clause and its parameters for a patch, stamping `updated_at`. Fields the patch leaves out stay as they are. */
export function assignments<P extends object>(patch: P, columns: Columns<P>) {
  const entries = Object.entries(patch).filter(([key, value]) => value !== undefined && key in columns) as [keyof P, unknown][]
  return {
    sql: [...entries.map(([key]) => `${columns[key][0]} = ?`), 'updated_at = ?'].join(', '),
    params: [...entries.map(([key, value]) => columns[key][1](value)), Date.now()] as (string | number | null)[],
  }
}

/** `descendants(id)`: the run `?` and every run below it. */
export const DESCENDANTS = `WITH RECURSIVE descendants(id) AS (
  SELECT ? UNION ALL SELECT r.id FROM workflow_runs r JOIN descendants ON r.parent_run_id = descendants.id
)`

/**
 * `ancestors(run_id, step_id, depth)`: the run and step `?, ?` at depth 0, then each run above, nearest
 * first, with its step that started the run below.
 */
export const ANCESTORS = `WITH RECURSIVE ancestors(run_id, step_id, depth) AS (
  SELECT ?, ?, 0
  UNION ALL SELECT r.parent_run_id, r.parent_step_id, ancestors.depth + 1 FROM workflow_runs r JOIN ancestors ON r.id = ancestors.run_id
  WHERE r.parent_run_id IS NOT NULL
)`
