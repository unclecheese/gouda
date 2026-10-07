import type { WorkflowDef } from '../../contract.ts'
import { workflowEdges } from '../definition.ts'

/** The steps whose every path from a root crosses a blocked step. A live branch keeps a shared successor
 *  reachable even when another of its predecessors is blocked. */
export function unreachableSteps(def: WorkflowDef, blocked: ReadonlySet<string>, roots: ReadonlySet<string> = new Set()): Set<string> {
  const edges = workflowEdges(def.steps)
  const alive = new Set<string>()
  for (let changed = true; changed;) {
    changed = false
    for (const step of def.steps) {
      if (alive.has(step.id) || blocked.has(step.id)) continue
      const after = edges.get(step.id) ?? []
      // A chosen branch target acts as a root even if its declared predecessor was skipped.
      if (roots.has(step.id) || !after.length || after.some((id) => alive.has(id))) {
        alive.add(step.id)
        changed = true
      }
    }
  }
  return new Set(def.steps.map((step) => step.id).filter((id) => !alive.has(id) && !blocked.has(id)))
}
