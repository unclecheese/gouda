// How a definition reads as a list: the order the steps draw in and how far each one indents. The run's
// step list reads it from the definition the run froze, so the list it draws is the graph that runs.
import type { WorkflowDef, WorkflowStep } from './contract.ts'
import { workflowEdges } from './server/definition.ts'

/** One row of the list: the graph in reading order. `parents` are the step ids it waits on, so a join can say so. */
export type GraphRow = { id: string; depth: number; parents: readonly string[] }

const MAX_DEPTH = 4

/**
 * Roots come first in declaration order and every other step lands after the last of its predecessors,
 * which puts a chain under the step that starts it rather than at the bottom.
 *
 * Only a fork indents: a branch target, or a step that waits on more than one. A straight chain stays
 * flush under its first step, so a ten-step chain doesn't become a staircase.
 */
export function graphOrder(def: WorkflowDef): GraphRow[] {
  const graph = workflowEdges(def.steps)
  const branchTargets = new Set(def.steps.flatMap((step) => Object.values(step.branches ?? {})))
  const declared = new Map(def.steps.map((step, index) => [step.id, index]))
  const waiting = new Set(def.steps.map((step) => step.id))
  const placedAt = new Map<string, number>()
  const rank = new Map<string, number>()
  const rows: GraphRow[] = []

  const row = (id: string): GraphRow => {
    const parents = (graph.get(id) ?? []).filter((parent) => declared.has(parent))
    const forks = parents.length > 1 || branchTargets.has(id)
    const depth = parents.length ? Math.min(MAX_DEPTH, (forks ? 1 : 0) + Math.max(...parents.map((parent) => rank.get(parent) ?? 0))) : 0
    rank.set(id, depth)
    placedAt.set(id, rows.length)
    waiting.delete(id)
    return { id, depth, parents }
  }

  while (waiting.size) {
    const ready = [...waiting].filter((id) => (graph.get(id) ?? []).every((parent) => !waiting.has(parent)))
    // A cycle leaves nothing ready. Every step still has to draw, so the rest go out in declaration order.
    if (!ready.length) {
      for (const id of [...waiting].sort((a, b) => declared.get(a)! - declared.get(b)!)) rows.push(row(id))
      break
    }
    const key = (id: string): [number, number] => {
      const parents = (graph.get(id) ?? []).filter((parent) => placedAt.has(parent))
      return [parents.length ? Math.max(...parents.map((parent) => placedAt.get(parent)!)) : -1, declared.get(id)!]
    }
    const next = ready.sort((a, b) => {
      const [aLast, aDeclared] = key(a)
      const [bLast, bDeclared] = key(b)
      return bLast - aLast || aDeclared - bDeclared
    })[0]!
    rows.push(row(next))
  }
  return rows
}

/** A run's steps in graph order, each with its row. A step the definition doesn't know goes last, flush. */
export function orderSteps(def: WorkflowDef, steps: readonly WorkflowStep[]): (GraphRow & { step: WorkflowStep })[] {
  const byId = new Map(steps.map((step) => [step.stepId, step]))
  const ordered = graphOrder(def).flatMap((row) => {
    const step = byId.get(row.id)
    return step ? [{ ...row, step }] : []
  })
  const placed = new Set(ordered.map((row) => row.id))
  return [...ordered, ...steps.filter((step) => !placed.has(step.stepId)).map((step) => ({ id: step.stepId, depth: 0, parents: [], step }))]
}
