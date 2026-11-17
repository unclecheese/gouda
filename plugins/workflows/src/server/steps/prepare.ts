import type { JsonValue, WorkflowStep, WorkflowStepDef, WorkflowValue } from '../../contract.ts'
import { FINISHED_STEP } from '../../statuses.ts'
import { stepValues } from '../bindings.ts'
import { workflowAncestors } from '../definition.ts'
import type { RunRecord } from '../store.ts'
import { CHILD_KINDS } from '../tree.ts'
import { renderTemplate, renderWith, type RunPlace } from '../templates.ts'

/**
 * A step's output as text: its structured value when it has one, its result otherwise. An isolated
 * agent step without a schema puts out its text: the structured value beside it names its worktree for bindings.
 */
export function stepOutput(row: Pick<WorkflowStep, 'result' | 'structured'>, def?: WorkflowStepDef): string {
  const text = def?.isolation === 'worktree' && def.schema == null && !CHILD_KINDS.has(def.kind)
  if (row.structured != null && !text) return typeof row.structured === 'string' ? row.structured : JSON.stringify(row.structured)
  if (row.result == null) return ''
  return typeof row.result === 'string' ? row.result : JSON.stringify(row.result)
}

/** What a handler is given besides the run and its signal. */
export type PreparedStep = {
  def: WorkflowStepDef
  renderedPrompt: string
  inputs: Readonly<Record<string, WorkflowValue>>
  upstream: { id: string; name: string; output: string }[]
  values: Record<string, JsonValue>
}

/** Everything a step reads from the run, and the worktree it works in, before its handler starts. Throws with the reason when the step can't start. */
export function prepareStep(run: RunRecord, def: WorkflowStepDef, rows: readonly WorkflowStep[], edges: ReadonlyMap<string, string[]>, place?: RunPlace): PreparedStep {
  const defs = new Map(run.def.steps.map((step) => [step.id, step]))
  const upstream = (edges.get(def.id) ?? []).flatMap((id) => {
    const row = rows.find((candidate) => candidate.stepId === id)
    return row && FINISHED_STEP.has(row.status) ? [{ id, name: row.name, output: stepOutput(row, defs.get(id)) }] : []
  })
  const steps = rows.map((row) => ({ stepId: row.stepId, status: row.status, output: stepOutput(row, defs.get(row.stepId)), structured: row.structured as JsonValue | null }))
  const rendered = renderWith(def.with, steps, run.inputs, place)
  return {
    def: rendered ? { ...def, with: rendered } : def,
    renderedPrompt: renderTemplate(def.prompt, steps, run.inputs, place),
    inputs: run.inputs,
    upstream,
    values: stepValues(rows, workflowAncestors(edges, def.id) ?? new Set()),
  }
}
