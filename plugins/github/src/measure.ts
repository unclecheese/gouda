// The arithmetic of Measure across the stack, shared by the service's summary for Claude and the chart.
import type { MeasuredBranch, StackMeasureRun } from './contract.ts'

export function median(values: readonly number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** A value as it's shown: whole from 100 up, else to three significant figures. */
export const rounded = (value: number) => (Math.abs(value) >= 100 ? Math.round(value) : Number(value.toPrecision(3)))
export const signed = (value: number) => `${value >= 0 ? '+' : ''}${rounded(value)}`

/** How a measured branch's median moved from the measured branch below it, by `by` and, when that one isn't 0, by `percent`. */
export type Move = { branch: MeasuredBranch; from: MeasuredBranch; by: number; percent: number | null }

/** Each measured branch's move from the one below, bottom first, and the biggest of them when there's more than one to compare. */
export function movesOf(run: Pick<StackMeasureRun, 'branches'>): { moves: Move[]; biggest: Move | null } {
  const measured = run.branches.filter((branch) => branch.median != null)
  const moves = measured.slice(1).map((branch, i): Move => {
    const from = measured[i]!
    const by = branch.median! - from.median!
    return { branch, from, by, percent: from.median ? (by / from.median) * 100 : null }
  })
  const biggest = moves.length > 1 ? moves.reduce((top, move) => (Math.abs(move.by) > Math.abs(top.by) ? move : top)) : null
  return { moves, biggest }
}
