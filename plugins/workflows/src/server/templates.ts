import type { JsonValue, WorkflowStepStatus } from '../contract.ts'
import { FINISHED_STEP } from '../statuses.ts'
import { MISSING, readPointer } from './bindings.ts'
import { fieldPointer, INPUT_RE, PLACE_RE, TEMPLATE_RE, templatePath, WorkflowValidationError } from './definition.ts'

/**
 * What `${steps.<id>.output}` can read: a step of the run, by its definition id, with its output as text, and the
 * structured output `${steps.<id>.output.<field>}` reads a field of.
 */
export type TemplateStep = { stepId: string; status: WorkflowStepStatus; output: string; structured?: JsonValue | null }

/** A value as a prompt reads it: a string as it is, anything else as JSON. */
export function workflowText(value: JsonValue): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** The worktree a run works in and its pull request, as `${worktree.path}`, `${worktree.branch}` and `${pr.number}` read them. */
export type RunPlace = { path: string; branch: string; pr: number | null }

// Every kind of reference in one pass, so text a step put out is never read as a template itself.
const REFERENCE_RE = new RegExp(`${TEMPLATE_RE.source}|${INPUT_RE.source}|${PLACE_RE.source}`, 'g')

function placeValue(key: string, place: RunPlace | undefined): string {
  if (!place) throw new WorkflowValidationError([`'\${${key}}' reads the run’s worktree, which it has none of`])
  if (key === 'worktree.path') return place.path
  if (key === 'worktree.branch') return place.branch
  if (place.pr == null) throw new WorkflowValidationError([`'\${pr.number}' reads the pull request’s number, and the worktree has none`])
  return String(place.pr)
}

/**
 * Substitutes `${steps.<id>.output}`, `${steps.<id>.output.<field>}`, `${inputs.<name>}`, and `${worktree.path}`,
 * `${worktree.branch}` and `${pr.number}` from `place`. A reference to a step that hasn't finished, to a field its
 * output doesn't have, or to a pull request the worktree hasn't got, throws, so the step fails rather than reading
 * nothing. An optional input left out reads as empty.
 */
export function renderTemplate(text: string | undefined, steps: readonly TemplateStep[], inputs: Readonly<Record<string, JsonValue>> = {}, place?: RunPlace): string {
  return (text ?? '').replace(REFERENCE_RE, (match: string, id: string | undefined, fields: string | undefined, name: string | undefined, key: string | undefined) => {
    if (key !== undefined) return placeValue(key, place)
    if (id === undefined) return Object.hasOwn(inputs, name!) ? workflowText(inputs[name!]!) : ''
    const step = steps.find((candidate) => candidate.stepId === id)
    if (!step) throw new WorkflowValidationError([`invalid template reference '${id}'`])
    if (!FINISHED_STEP.has(step.status)) throw new WorkflowValidationError([`template reference '${id}' points to a ${step.status} step`])
    if (!fields) return step.output
    const value = step.structured == null ? MISSING : readPointer(step.structured, fieldPointer(templatePath(fields)))
    if (value === MISSING) throw new WorkflowValidationError([`'${match}' reads nothing: the output of '${id}' has no such field`])
    return workflowText(value)
  })
}

/** One level of a contributed kind's `[steps.with]` table, rendered. A handler never sees a template:
 *  `terminal:command` gets the substituted command, not `${inputs.issue}`. */
export function renderWith(
  table: Record<string, unknown> | undefined,
  steps: readonly TemplateStep[],
  inputs: Readonly<Record<string, JsonValue>> = {},
  place?: RunPlace,
): Record<string, unknown> | undefined {
  if (!table) return undefined
  return Object.fromEntries(
    Object.entries(table).map(([key, value]) => [key, typeof value === 'string' ? renderTemplate(value, steps, inputs, place) : value]),
  )
}
