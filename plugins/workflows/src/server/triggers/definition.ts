// `[[triggers]]`: what is wrong with one as a file holds it, and what it does with an event.
import { matchesGlob } from 'node:path'
import type { JsonValue, WorkflowInput, WorkflowTrigger } from '../../contract.ts'
import { TRIGGER_EVENTS } from '../../triggers.ts'
import { bindingProblems, MISSING, readBinding } from '../bindings.ts'

const isTable = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** What is wrong with a definition's triggers. Each fills the inputs a run can't start without, from literals or the event. */
export function triggerProblems(triggers: readonly WorkflowTrigger[], inputs: readonly WorkflowInput[], declared: ReadonlySet<string>): string[] {
  const errors: string[] = []
  for (const [index, trigger] of triggers.entries()) {
    const label = `trigger ${index + 1}`
    if (!isTable(trigger)) {
      errors.push(`${label} must be a table`)
      continue
    }
    if (!TRIGGER_EVENTS.includes(trigger.on)) errors.push(`${label} on must be one of ${TRIGGER_EVENTS.join(', ')}`)
    const { branches } = trigger
    if (branches !== undefined && (!Array.isArray(branches) || !branches.every((branch) => typeof branch === 'string' && !!branch.trim()))) {
      errors.push(`${label} branches must be a list of branch patterns`)
    }
    if (trigger.with !== undefined && !isTable(trigger.with)) {
      errors.push(`${label} with must be a table of bindings`)
      continue
    }
    for (const [name, binding] of Object.entries(trigger.with ?? {})) {
      if (!declared.has(name)) errors.push(`${label} with names undeclared input '${name}'`)
      else errors.push(...bindingProblems(`${label} with '${name}'`, binding, { inputs: declared, steps: new Map(), sources: ['literal', 'event'] }))
    }
    for (const input of inputs) {
      if (input.required && input.default == null && !Object.hasOwn(trigger.with ?? {}, input.name)) {
        errors.push(`${label} doesn't fill required input '${input.name}'`)
      }
    }
  }
  return errors
}

/** Whether a trigger fires on a branch: any branch without patterns, else one a pattern matches. */
export const branchMatches = (trigger: WorkflowTrigger, branch: string): boolean =>
  !trigger.branches?.length || trigger.branches.some((pattern) => matchesGlob(branch, pattern))

/** The inputs a trigger reads from its event. One whose value is missing is left for its default. */
export function triggerInputs(trigger: WorkflowTrigger, event: JsonValue): Record<string, JsonValue> {
  const inputs: Record<string, JsonValue> = {}
  for (const [name, binding] of Object.entries(trigger.with ?? {})) {
    const value = readBinding(binding, { event })
    if (value !== MISSING) inputs[name] = value
  }
  return inputs
}
