// Typed bindings: a value read from a literal, an input, an earlier step's structured output, the
// For-each item or a trigger's event. Pure, so the runner, the kinds and the trigger service all
// resolve them the same way.
import type { BindingSource, JsonValue, WorkflowBinding, WorkflowStep } from '../contract.ts'
import { FINISHED_STEP } from '../statuses.ts'

/** What a binding reads when there is nothing there. Kept apart from null, which is a value. */
export const MISSING: unique symbol = Symbol('missing')
export type BindingRead = JsonValue | typeof MISSING

/** What a binding resolves against. `steps` holds the structured outputs a binding may read, by step id. */
export type BindingContext = {
  inputs?: Readonly<Record<string, JsonValue>>
  steps?: Readonly<Record<string, JsonValue>>
  item?: JsonValue
  event?: JsonValue
}

const SOURCES: readonly BindingSource[] = ['literal', 'input', 'step', 'item', 'event']
const DEFAULT_SOURCES: readonly BindingSource[] = ['literal', 'input', 'step']
const SOURCE_FIELDS: Record<BindingSource, readonly string[]> = {
  literal: ['literal'],
  input: ['input', 'pointer'],
  step: ['step', 'pointer'],
  item: ['item'],
  event: ['event'],
}
const SOURCE_NOUN: Record<BindingSource, string> = { literal: 'a literal', input: 'an input', step: 'a step', item: 'an item', event: 'an event' }
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const INDEX_RE = /^(0|[1-9][0-9]*)$/

/** An RFC 6901 pointer's keys, or null for one that isn't valid or names a prototype key. */
export function parsePointer(pointer: unknown): string[] | null {
  if (typeof pointer !== 'string') return null
  if (pointer === '') return []
  if (!pointer.startsWith('/')) return null
  const keys: string[] = []
  for (const encoded of pointer.slice(1).split('/')) {
    if (/~(?:[^01]|$)/.test(encoded)) return null
    const key = encoded.replace(/~1/g, '/').replace(/~0/g, '~')
    if (FORBIDDEN_KEYS.has(key)) return null
    keys.push(key)
  }
  return keys
}

/** The value a pointer names inside `value`, through own keys only, or MISSING. */
export function readPointer(value: JsonValue, pointer: string): BindingRead {
  const keys = parsePointer(pointer)
  if (!keys) throw new Error(`'${pointer}' is not a valid JSON pointer`)
  let current: JsonValue = value
  for (const key of keys) {
    if (current === null || typeof current !== 'object') return MISSING
    if (Array.isArray(current) && !INDEX_RE.test(key)) return MISSING
    if (!Object.hasOwn(current, key)) return MISSING
    current = (current as Record<string, JsonValue>)[key]!
  }
  return current
}

/** The structured outputs of the steps that finished, or ended in one of `statuses`, by step id, limited to `only` when given. */
export function stepValues(rows: readonly WorkflowStep[], only?: ReadonlySet<string>, statuses = FINISHED_STEP): Record<string, JsonValue> {
  return Object.fromEntries(rows
    .filter((row) => statuses.has(row.status) && row.structured != null && (!only || only.has(row.stepId)))
    .map((row) => [row.stepId, row.structured as JsonValue]))
}

const own = (values: Readonly<Record<string, JsonValue>> | undefined, key: string): JsonValue | undefined =>
  values && Object.hasOwn(values, key) ? values[key] : undefined

/** The source a well-formed binding reads. */
export const bindingSource = (binding: WorkflowBinding): BindingSource => SOURCES.find((source) => Object.hasOwn(binding, source))!

/**
 * What a binding reads: the value at its source and pointer, else its fallback, else MISSING. What
 * to do about a missing value is the caller's: an optional destination leaves it out, a required one fails.
 */
export function readBinding(binding: WorkflowBinding, context: BindingContext): BindingRead {
  let value: BindingRead
  if ('literal' in binding) value = binding.literal
  else {
    const [root, pointer] =
      'input' in binding ? [own(context.inputs, binding.input), binding.pointer]
      : 'step' in binding ? [own(context.steps, binding.step), binding.pointer]
      : 'item' in binding ? [context.item, binding.item]
      : [context.event, binding.event]
    value = root === undefined ? MISSING : readPointer(root, pointer ?? '')
  }
  if (value === MISSING) value = binding.fallback === undefined ? MISSING : binding.fallback
  if (value === MISSING) return MISSING
  if (binding.as === 'json-text') return JSON.stringify(value)
  if (binding.as === 'text') {
    if (value !== null && typeof value === 'object') throw new Error('only a string, number, boolean or null can be read as text')
    return String(value)
  }
  return value
}

/** Whether a value is one JSON can hold. TOML can also hold dates, which a binding can't. */
export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  return Object.values(value).every(isJsonValue)
}

/** Where a binding is checked. `steps` maps each step id to whether it has structured output. */
export type BindingScope = {
  inputs: ReadonlySet<string>
  steps: ReadonlyMap<string, boolean>
  /** Whether the place holding the binding runs after `step`. Absent means any step may be read. */
  precedes?: (step: string) => boolean
  /** The sources this place may read. Defaults to literal, input and step. */
  sources?: readonly BindingSource[]
}

const listed = (words: readonly string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`)

/** What is wrong with a binding as a definition holds it, labelled with where it sits. */
export function bindingProblems(label: string, value: unknown, scope: BindingScope): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [`${label} must be a binding table, such as { step = "id", pointer = "/field" }`]
  }
  const sources = scope.sources ?? DEFAULT_SOURCES
  const raw = value as Record<string, unknown>
  const present = SOURCES.filter((source) => Object.hasOwn(raw, source))
  if (present.length !== 1) return [`${label} must read exactly one of ${listed(sources)}`]
  const source = present[0]!
  if (!sources.includes(source)) return [`${label} can't read ${SOURCE_NOUN[source]} here`]
  const errors: string[] = []
  const allowed = [...SOURCE_FIELDS[source], 'fallback', 'as']
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) errors.push(`${label} can't take '${key}'`)
  if (source === 'literal' && !isJsonValue(raw.literal)) errors.push(`${label} literal must be a JSON value`)
  if (raw.fallback !== undefined && !isJsonValue(raw.fallback)) errors.push(`${label} fallback must be a JSON value`)
  if (raw.as !== undefined && raw.as !== 'text' && raw.as !== 'json-text') errors.push(`${label} as must be 'text' or 'json-text'`)
  const pointer = source === 'item' || source === 'event' ? raw[source] : raw.pointer
  if (pointer !== undefined && !parsePointer(pointer)) errors.push(`${label} pointer '${String(pointer)}' is not a valid JSON pointer`)
  if (source === 'input' || source === 'step') {
    const name = raw[source]
    if (typeof name !== 'string' || !name.trim()) errors.push(`${label} ${source} must be a name`)
    else if (source === 'input' && !scope.inputs.has(name)) errors.push(`${label} references undeclared input '${name}'`)
    else if (source === 'step') {
      const structured = scope.steps.get(name)
      if (structured === undefined) errors.push(`${label} references unknown step '${name}'`)
      else if (scope.precedes && !scope.precedes(name)) errors.push(`${label} references '${name}', which is not one of its predecessors`)
      else if (!structured) errors.push(`${label} references '${name}', which has no structured output`)
    }
  }
  return errors
}
