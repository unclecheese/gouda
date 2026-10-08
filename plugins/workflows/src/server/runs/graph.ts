import type { WorkflowDef, WorkflowStep, WorkflowStepDef } from '../../contract.ts'
import { workflowEdges } from '../../workflow-edges.ts'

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

/** What a decision that chose `taken` leaves behind: the other branch targets still pending, and
 *  everything only they lead to. A shared successor stays reachable through the chosen branch. */
export function untakenSteps(def: WorkflowDef, decision: WorkflowStepDef, taken: string, steps: readonly Pick<WorkflowStep, 'stepId' | 'status'>[]): Set<string> {
  const status = new Map(steps.map((step) => [step.stepId, step.status]))
  const skipped = new Set(steps.filter((step) => step.status === 'skipped').map((step) => step.stepId))
  for (const target of Object.values(decision.branches ?? {})) {
    if (target !== taken && status.get(target) === 'pending') skipped.add(target)
  }
  for (const id of unreachableSteps(def, skipped, new Set([taken]))) skipped.add(id)
  return new Set([...skipped].filter((id) => status.get(id) === 'pending'))
}

/** Every step that waits on `id`, directly or through the steps between them. */
export function successorSteps(def: WorkflowDef, id: string): Set<string> {
  const edges = workflowEdges(def.steps)
  const found = new Set<string>()
  for (let changed = true; changed;) {
    changed = false
    for (const step of def.steps) {
      if (found.has(step.id) || !(edges.get(step.id) ?? []).some((after) => after === id || found.has(after))) continue
      found.add(step.id)
      changed = true
    }
  }
  return found
}
