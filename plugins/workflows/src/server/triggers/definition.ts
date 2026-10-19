// `[[triggers]]`: what is wrong with one as a file holds it, and what it does with an event.
import { createHash } from 'node:crypto'
import { matchesGlob } from 'node:path'
import { isTable } from '@gouda/core/values.ts'
import { BINDING_PLACES } from '../../binding-places.ts'
import { CADENCE_FORMS, CADENCE_KEYS, type CadenceKey, knownTimezone, parseDaily, parseEvery, parseWeekly, SCHEDULE_KEYS } from '../../cadence.ts'
import type { JsonValue, WorkflowInput, WorkflowProblem, WorkflowTrigger } from '../../contract.ts'
import { PULL_FILTER_KEYS, PULL_TRIGGER_EVENTS, TRIGGER_EVENTS } from '../../triggers.ts'
import { bindingProblems, MISSING, readBinding } from '../bindings.ts'

/** A value with its tables' keys in order, so two tables that say the same thing read the same. */
const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted)
  if (!isTable(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]))
}

/** The trigger's `id`, or without one, a name made from what it does: its event, branches, pull request filters, cadence, zone and bindings. */
export const triggerId = (trigger: WorkflowTrigger): string =>
  trigger.id ?? `~${createHash('sha256').update(JSON.stringify(sorted({
    on: trigger.on,
    branches: trigger.branches ?? [],
    authors: trigger.authors,
    draft: trigger.draft,
    labels: trigger.labels,
    every: trigger.every,
    daily: trigger.daily,
    weekly: trigger.weekly,
    timezone: trigger.timezone,
    with: trigger.with ?? {},
  }))).digest('hex').slice(0, 12)}`

const CADENCE_READERS: Record<CadenceKey, (text: unknown) => unknown> = { every: parseEvery, daily: parseDaily, weekly: parseWeekly }

/** What is wrong with a trigger's cadence and zone: one cadence that reads on a schedule, and neither on anything else. */
function scheduleProblems(trigger: WorkflowTrigger, label: string): string[] {
  if (trigger.on !== 'schedule') return SCHEDULE_KEYS.filter((key) => trigger[key] !== undefined).map((key) => `${label} ${key} is for schedules only`)
  const errors: string[] = []
  const named = CADENCE_KEYS.filter((key) => trigger[key] !== undefined)
  if (!named.length) errors.push(`${label} needs one of every, daily or weekly`)
  else if (named.length > 1) errors.push(`${label} has more than one of every, daily and weekly: keep one`)
  else if (CADENCE_READERS[named[0]!](trigger[named[0]!]) == null) errors.push(`${label} ${named[0]} must be ${CADENCE_FORMS[named[0]!]}`)
  if (trigger.timezone !== undefined && !knownTimezone(trigger.timezone)) errors.push(`${label} timezone must be an IANA name such as "Europe/London"`)
  if (trigger.branches !== undefined) errors.push(`${label} branches can’t be set on a schedule, which runs in a new worktree off the default branch`)
  return errors
}

const isNameList = (value: unknown): boolean => Array.isArray(value) && value.every((each) => typeof each === 'string' && !!each.trim())

/** What is wrong with a trigger's pull request filters: lists of names and a true or false draft, on a pull request's event only. */
function pullFilterProblems(trigger: WorkflowTrigger, label: string): string[] {
  const set = PULL_FILTER_KEYS.filter((key) => trigger[key] !== undefined)
  if (!PULL_TRIGGER_EVENTS.has(trigger.on)) return set.map((key) => `${label} ${key} is for pull request triggers only`)
  const errors: string[] = []
  if (trigger.authors !== undefined && !isNameList(trigger.authors)) errors.push(`${label} authors must be a list of GitHub logins`)
  if (trigger.labels !== undefined && !isNameList(trigger.labels)) errors.push(`${label} labels must be a list of label names`)
  if (trigger.draft !== undefined && typeof trigger.draft !== 'boolean') errors.push(`${label} draft must be true or false`)
  return errors
}

/**
 * What is wrong with a definition's triggers. Each fills the inputs a run can't start without, from
 * literals or the event, and two can't share a name, given or made from what they do.
 */
export function triggerProblems(triggers: readonly WorkflowTrigger[], inputs: readonly WorkflowInput[], declared: ReadonlySet<string>): WorkflowProblem[] {
  const errors: WorkflowProblem[] = []
  const names = new Map<string, number>()
  for (const [index, trigger] of triggers.entries()) {
    const label = `trigger ${index + 1}`
    const at = { trigger: index }
    const add = (...messages: string[]) => errors.push(...messages.map((message) => ({ message, at })))
    if (!isTable(trigger)) {
      add(`${label} must be a table`)
      continue
    }
    if (trigger.id !== undefined && (typeof trigger.id !== 'string' || !trigger.id.trim() || trigger.id.startsWith('~'))) {
      add(`${label} id must be text that doesn't start with ~`)
    } else {
      const name = triggerId(trigger)
      const first = names.get(name)
      if (first == null) names.set(name, index + 1)
      else add(trigger.id === undefined ? `${label} does what trigger ${first} does: give one of them an id` : `${label} has the same id as trigger ${first}: '${name}'`)
    }
    if (!TRIGGER_EVENTS.includes(trigger.on)) add(`${label} on must be one of ${TRIGGER_EVENTS.join(', ')}`)
    const { branches } = trigger
    if (trigger.on !== 'schedule' && branches !== undefined && (!Array.isArray(branches) || !branches.every((branch) => typeof branch === 'string' && !!branch.trim()))) {
      add(`${label} branches must be a list of branch patterns`)
    }
    add(...scheduleProblems(trigger, label))
    add(...pullFilterProblems(trigger, label))
    if (trigger.with !== undefined && !isTable(trigger.with)) {
      add(`${label} with must be a table of bindings`)
      continue
    }
    for (const [name, binding] of Object.entries(trigger.with ?? {})) {
      if (!declared.has(name)) add(`${label} with names undeclared input '${name}'`)
      else add(...bindingProblems(`${label} with '${name}'`, binding, { inputs: declared, steps: new Map(), sources: BINDING_PLACES.trigger }))
    }
    for (const input of inputs) {
      if (input.required && input.default == null && !Object.hasOwn(trigger.with ?? {}, input.name)) {
        add(`${label} doesn't fill required input '${input.name}'`)
      }
    }
  }
  return errors
}

/** Whether a trigger fires on a branch: any branch without patterns, else one a pattern matches. */
export const branchMatches = (trigger: WorkflowTrigger, branch: string): boolean =>
  !trigger.branches?.length || trigger.branches.some((pattern) => matchesGlob(branch, pattern))

const named = (names: readonly string[], name: unknown) => typeof name === 'string' && names.some((each) => each.toLowerCase() === name.toLowerCase())

/** Whether a trigger's pull request filters let its event's pull request through. Names match whatever their case. */
export function pullMatches(trigger: WorkflowTrigger, event: JsonValue): boolean {
  const pr = isTable(event) && isTable(event.pr) ? event.pr : {}
  if (trigger.authors?.length && !named(trigger.authors, pr.author)) return false
  if (trigger.draft !== undefined && (pr.draft === true) !== trigger.draft) return false
  const labels = Array.isArray(pr.labels) ? pr.labels : []
  return !trigger.labels?.length || labels.some((label) => named(trigger.labels!, label))
}

/** The inputs a trigger reads from its event. One whose value is missing is left for its default. */
export function triggerInputs(trigger: WorkflowTrigger, event: JsonValue): Record<string, JsonValue> {
  const inputs: Record<string, JsonValue> = {}
  for (const [name, binding] of Object.entries(trigger.with ?? {})) {
    const value = readBinding(binding, { event })
    if (value !== MISSING) inputs[name] = value
  }
  return inputs
}
