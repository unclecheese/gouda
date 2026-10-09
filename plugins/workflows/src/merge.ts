// Folding my unsaved edits onto a file that changed underneath them. Steps line up by id and the rest
// of the definition by field. Whatever only one side changed takes that side's change, and whatever
// both sides changed keeps mine, whole: a step is mine or theirs, never a blend of the two.
import { same } from '@gouda/core/values.ts'
import type { WorkflowDef, WorkflowStepDef } from './contract.ts'

/** Mine, unless I left it as it was. */
const pick = <T>(base: T, mine: T, theirs: T): T => (same(base, mine) ? theirs : mine)

/** Whether the ids both lists keep from the base sit in a different order from it. */
function reordered(base: string[], side: string[], kept: Set<string>): boolean {
  return !same(base.filter((id) => kept.has(id)), side.filter((id) => kept.has(id)))
}

/** `into` with the ids only `from` has, each placed after the nearest id before it in `from` that's already placed. */
function weave(into: string[], from: string[], added: Set<string>): string[] {
  const order = [...into]
  from.forEach((id, i) => {
    if (!added.has(id)) return
    const before = from.slice(0, i).findLast((earlier) => order.includes(earlier))
    order.splice(before == null ? 0 : order.indexOf(before) + 1, 0, id)
  })
  return order
}

/** The steps with a missing `after` written out as the step declared before it, each one that was noted in `implicit`. */
function resolved(steps: WorkflowStepDef[], implicit: WeakSet<WorkflowStepDef>): WorkflowStepDef[] {
  return steps.map((step, i) => {
    if (step.after) return step
    const written = { ...step, after: i > 0 ? [steps[i - 1]!.id] : [] }
    implicit.add(written)
    return written
  })
}

function mergeSteps(base: WorkflowStepDef[], mine: WorkflowStepDef[], theirs: WorkflowStepDef[]): WorkflowStepDef[] {
  // Every side's `after` is written out before anything moves, so a step never comes to wait on whatever lands before it.
  const implicit = new WeakSet<WorkflowStepDef>()
  const byId = (steps: WorkflowStepDef[]) => new Map(resolved(steps, implicit).map((step) => [step.id, step]))
  const [b, m, t] = [byId(base), byId(mine), byId(theirs)]
  const [baseIds, mineIds, theirIds] = [base, mine, theirs].map((steps) => steps.map((step) => step.id)) as [string[], string[], string[]]
  // A reorder only theirs made is kept; otherwise mine's order stands. The other side's steps are woven in.
  const everywhere = new Set(baseIds.filter((id) => m.has(id) && t.has(id)))
  const theirsLead = reordered(baseIds, theirIds, everywhere) && !reordered(baseIds, mineIds, everywhere)
  const [lead, follow] = theirsLead ? [theirIds, mineIds] : [mineIds, theirIds]
  const order = weave(lead, follow, new Set(follow.filter((id) => !lead.includes(id))))
  const steps = order.flatMap((id) => {
    const merged = b.has(id) ? pick(b.get(id), m.get(id), t.get(id)) : (m.get(id) ?? t.get(id))
    return merged ? [merged] : []
  })
  // A step that left `after` to its place does again wherever its place still says the same.
  return steps.map((step, i) => {
    if (!implicit.has(step) || !same(step.after, i > 0 ? [steps[i - 1]!.id] : [])) return step
    const { after: _, ...rest } = step
    return rest
  })
}

/** My edits from `base` folded onto `theirs`, the file as it is now. */
export function mergeWorkflow(base: WorkflowDef, mine: WorkflowDef, theirs: WorkflowDef): WorkflowDef {
  const merged: Record<string, unknown> = {}
  const keys = new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)].filter((key) => key !== 'steps'))
  for (const key of keys) {
    const value = pick((base as Record<string, unknown>)[key], (mine as Record<string, unknown>)[key], (theirs as Record<string, unknown>)[key])
    if (value !== undefined) merged[key] = value
  }
  return { ...(merged as Omit<WorkflowDef, 'steps'>), steps: mergeSteps(base.steps, mine.steps, theirs.steps) }
}
