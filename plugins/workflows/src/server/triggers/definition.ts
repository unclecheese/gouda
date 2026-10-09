// `[[triggers]]`: what is wrong with one as a file holds it, and what it does with an event.
import { createHash } from 'node:crypto'
import { matchesGlob } from 'node:path'
import { BINDING_PLACES } from '../../binding-places.ts'
import type { JsonValue, WorkflowInput, WorkflowTrigger } from '../../contract.ts'
import { TRIGGER_EVENTS } from '../../triggers.ts'
import { bindingProblems, MISSING, readBinding } from '../bindings.ts'

const isTable = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** A value with its tables' keys in order, so two tables that say the same thing read the same. */
const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted)
  if (!isTable(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]))
}

/** The trigger's `id`, or without one, a name made from what it does: its event, branches and bindings. */
export const triggerId = (trigger: WorkflowTrigger): string =>
  trigger.id ?? `~${createHash('sha256').update(JSON.stringify(sorted({ on: trigger.on, branches: trigger.branches ?? [], with: trigger.with ?? {} }))).digest('hex').slice(0, 12)}`

/**
 * What is wrong with a definition's triggers. Each fills the inputs a run can't start without, from
 * literals or the event, and two can't share a name, given or made from what they do.
 */
export function triggerProblems(triggers: readonly WorkflowTrigger[], inputs: readonly WorkflowInput[], declared: ReadonlySet<string>): string[] {
  const errors: string[] = []
  const names = new Map<string, number>()
  for (const [index, trigger] of triggers.entries()) {
    const label = `trigger ${index + 1}`
    if (!isTable(trigger)) {
      errors.push(`${label} must be a table`)
      continue
    }
    if (trigger.id !== undefined && (typeof trigger.id !== 'string' || !trigger.id.trim() || trigger.id.startsWith('~'))) {
      errors.push(`${label} id must be text that doesn't start with ~`)
    } else {
      const name = triggerId(trigger)
      const first = names.get(name)
      if (first == null) names.set(name, index + 1)
      else errors.push(trigger.id === undefined ? `${label} does what trigger ${first} does: give one of them an id` : `${label} has the same id as trigger ${first}: '${name}'`)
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
      else errors.push(...bindingProblems(`${label} with '${name}'`, binding, { inputs: declared, steps: new Map(), sources: BINDING_PLACES.trigger }))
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
