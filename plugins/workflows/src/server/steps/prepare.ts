import type { JsonValue, WorkflowStep, WorkflowStepDef, WorkflowValue } from '../../contract.ts'
import { FINISHED_STEP } from '../../statuses.ts'
import { stepValues } from '../bindings.ts'
import { workflowAncestors } from '../definition.ts'
import type { RunRecord } from '../store.ts'
import { renderTemplate, renderWith } from '../templates.ts'

/** A step's output as text: its structured value when it has one, its result otherwise. */
export function stepOutput(row: Pick<WorkflowStep, 'result' | 'structured'>): string {
  if (row.structured != null) return typeof row.structured === 'string' ? row.structured : JSON.stringify(row.structured)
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

/** Everything a step reads from the run before its handler starts. Throws with the reason when the step can't start. */
export function prepareStep(run: RunRecord, def: WorkflowStepDef, rows: readonly WorkflowStep[], edges: ReadonlyMap<string, string[]>): PreparedStep {
  const upstream = (edges.get(def.id) ?? []).flatMap((id) => {
    const row = rows.find((candidate) => candidate.stepId === id)
    return row && FINISHED_STEP.has(row.status) ? [{ id, name: row.name, output: stepOutput(row) }] : []
  })
  const steps = rows.map((row) => ({ stepId: row.stepId, status: row.status, output: stepOutput(row) }))
  const rendered = renderWith(def.with, steps, run.inputs)
  return {
    def: rendered ? { ...def, with: rendered } : def,
    renderedPrompt: renderTemplate(def.prompt, steps, run.inputs),
    inputs: run.inputs,
    upstream,
    values: stepValues(rows, workflowAncestors(edges, def.id) ?? new Set()),
  }
}
