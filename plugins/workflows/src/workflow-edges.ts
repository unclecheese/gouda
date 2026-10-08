import type { WorkflowStepDef } from './contract.ts'

/**
 * The edges, derived and never stored. A step with an `after` list waits on exactly those steps; a
 * step without one waits on the step declared before it, which is what a plain list always meant.
 * `after = []` is an explicit root.
 */
export function workflowEdges(steps: readonly Pick<WorkflowStepDef, 'id' | 'after'>[]): Map<string, string[]> {
  const edges = new Map<string, string[]>()
  steps.forEach((step, index) => {
    const previous = index > 0 ? steps[index - 1]!.id : undefined
    edges.set(step.id, step.after ?? (previous ? [previous] : []))
  })
  return edges
}
