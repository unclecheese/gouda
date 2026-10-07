import type { WorkflowStepStatus, WorkflowValue } from '../contract.ts'
import { INPUT_RE, TEMPLATE_RE, WorkflowValidationError } from './definition.ts'

/** What `${steps.<id>.output}` can read: a step of the run, by its definition id, with its output as text. */
export type TemplateStep = { stepId: string; status: WorkflowStepStatus; output: string }

/** An input as a prompt reads it: a string as it is, anything else as JSON. */
export function workflowText(value: WorkflowValue): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/**
 * Substitutes `${steps.<id>.output}` and `${inputs.<name>}`. A reference to a step that isn't done
 * throws, so the step fails rather than reading nothing. An optional input left out reads as empty.
 */
export function renderTemplate(text: string | undefined, steps: readonly TemplateStep[], inputs: Readonly<Record<string, WorkflowValue>> = {}): string {
  return (text ?? '')
    .replace(TEMPLATE_RE, (_match, id: string) => {
      const step = steps.find((candidate) => candidate.stepId === id)
      if (!step) throw new WorkflowValidationError([`invalid template reference '${id}'`])
      if (step.status !== 'done') throw new WorkflowValidationError([`template reference '${id}' points to a ${step.status} step`])
      return step.output
    })
    .replace(INPUT_RE, (_match, name: string) => (Object.hasOwn(inputs, name) ? workflowText(inputs[name]!) : ''))
}

/** One level of a contributed kind's `[steps.with]` table, rendered. A handler never sees a template:
 *  `terminal:command` gets the substituted command, not `${inputs.issue}`. */
export function renderWith(
  table: Record<string, unknown> | undefined,
  steps: readonly TemplateStep[],
  inputs: Readonly<Record<string, WorkflowValue>> = {},
): Record<string, unknown> | undefined {
  if (!table) return undefined
  return Object.fromEntries(
    Object.entries(table).map(([key, value]) => [key, typeof value === 'string' ? renderTemplate(value, steps, inputs) : value]),
  )
}
