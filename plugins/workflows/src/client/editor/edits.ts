// The editing rules the Outline follows, as pure functions from a definition to a definition: adding
// a step after another, removing one without reconnecting its neighbours, moving one without changing
// what anything waits on, renaming with every reference following, and which steps a step may wait on,
// branch to or read.
import { isTable, same } from '@gouda/core/values.ts'
import { hasStructuredOutput } from '../../binding-places.ts'
import type { StepKindDescription, WorkflowDef, WorkflowStepDef } from '../../contract.ts'
import { fieldHome } from '../../step-fields.ts'
import { workflowEdges } from '../../workflow-edges.ts'

/** What the inspector shows: the workflow's settings, its inputs, outputs or triggers, or one step. */
export type Selection = { kind: 'settings' } | { kind: 'inputs' } | { kind: 'outputs' } | { kind: 'triggers' } | { kind: 'step'; id: string }

export const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]*$/
export const INPUT_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/

type Table = Record<string, unknown>

/** Every step `id` waits on, directly or through others. Null when the walk comes back to `id`. */
export function ancestors(def: Pick<WorkflowDef, 'steps'>, id: string): Set<string> | null {
  const edges = workflowEdges(def.steps)
  const seen = new Set<string>()
  const stack = [...(edges.get(id) ?? [])]
  while (stack.length) {
    const current = stack.pop()!
    if (current === id) return null
    if (seen.has(current)) continue
    seen.add(current)
    stack.push(...(edges.get(current) ?? []))
  }
  return seen
}

/** The steps `id` waits on directly, with a missing `after` read as the step declared before it. */
export const waitsOn = (def: Pick<WorkflowDef, 'steps'>, id: string): string[] => workflowEdges(def.steps).get(id) ?? []

/**
 * `steps` as they now stand, each still waiting on what `edges` says. A step that leaves `after` to its
 * position gets it written out when the step before it is no longer the one it waited on.
 */
function keepEdges(steps: WorkflowStepDef[], edges: ReadonlyMap<string, string[]>): WorkflowStepDef[] {
  return steps.map((step, index) => {
    const was = edges.get(step.id)
    if (step.after || !was) return step
    const implied = index > 0 ? [steps[index - 1]!.id] : []
    return same(implied, was) ? step : { ...step, after: was }
  })
}

/** An id no step has, made from `base`. */
export function uniqueStepId(def: Pick<WorkflowDef, 'steps'>, base: string): string {
  const stem = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '') || 'step'
  const taken = new Set(def.steps.map((step) => step.id))
  if (!taken.has(stem)) return stem
  let n = 2
  while (taken.has(`${stem}-${n}`)) n++
  return `${stem}-${n}`
}

/**
 * A new step of `kind`, straight after `afterId` and waiting on it alone, or at the end as a root when
 * there's none. Nothing else changes what it waits on, so a step is never slipped in between two.
 */
export function addStep(def: WorkflowDef, kind: string, name: string, afterId?: string): { def: WorkflowDef; id: string } {
  const id = uniqueStepId(def, kind.replace(/^.*:/, ''))
  const at = afterId == null ? -1 : def.steps.findIndex((step) => step.id === afterId)
  const step: WorkflowStepDef = { id, name, kind, after: at < 0 ? [] : [afterId!] }
  const steps = [...def.steps]
  steps.splice(at < 0 ? steps.length : at + 1, 0, step)
  return { def: { ...def, steps: keepEdges(steps, workflowEdges(def.steps)) }, id }
}

/** The step gone, and every edge that touched it. Its neighbours aren't joined up: a chain that loses its middle becomes two. */
export function removeStep(def: WorkflowDef, id: string): WorkflowDef {
  if (!def.steps.some((step) => step.id === id)) return def
  const edges = new Map([...workflowEdges(def.steps)].map(([step, after]) => [step, after.filter((parent) => parent !== id)]))
  const steps = def.steps
    .filter((step) => step.id !== id)
    .map((step) => (step.after?.includes(id) ? { ...step, after: step.after.filter((parent) => parent !== id) } : step))
  return { ...def, steps: keepEdges(steps, edges) }
}

/** The step one place up or down the list. What every step waits on stays as it was. */
export function moveStep(def: WorkflowDef, id: string, direction: -1 | 1): WorkflowDef {
  const from = def.steps.findIndex((step) => step.id === id)
  const to = from + direction
  if (from < 0 || to < 0 || to >= def.steps.length) return def
  const steps = [...def.steps]
  steps.splice(to, 0, ...steps.splice(from, 1))
  return { ...def, steps: keepEdges(steps, workflowEdges(def.steps)) }
}

/** The steps `id` could also wait on: not itself, not one it already waits on, and not one that waits on it, which would close a loop. */
export function waitCandidates(def: Pick<WorkflowDef, 'steps'>, id: string): string[] {
  const current = new Set(waitsOn(def, id))
  return def.steps
    .map((step) => step.id)
    .filter((candidate) => candidate !== id && !current.has(candidate) && !ancestors(def, candidate)?.has(id))
}

/** The steps a branch of `id` may take: those that wait on it, directly or through others. */
export function branchTargets(def: Pick<WorkflowDef, 'steps'>, id: string): string[] {
  return def.steps.map((step) => step.id).filter((candidate) => candidate !== id && ancestors(def, candidate)?.has(id))
}

/**
 * The steps a step binding may read: those with structured output and, given the step that holds the
 * binding, only those it waits on, directly or through others.
 */
export function bindableSteps(def: Pick<WorkflowDef, 'steps'>, describe: (kind: string) => StepKindDescription | undefined, holder?: string): string[] {
  const before = holder == null ? null : (ancestors(def, holder) ?? new Set<string>())
  return def.steps.filter((step) => (!before || before.has(step.id)) && hasStructuredOutput(step, describe(step.kind))).map((step) => step.id)
}

/** The step waiting on exactly `after`, written out. Empty makes it a root. */
export function setWaitsOn(def: WorkflowDef, id: string, after: string[]): WorkflowDef {
  return { ...def, steps: def.steps.map((step) => (step.id === id ? { ...step, after } : step)) }
}

/** Why `to` can't be the step's new id, or null when it can. */
export function stepIdProblem(def: Pick<WorkflowDef, 'steps'>, from: string, to: string): string | null {
  if (!STEP_ID_RE.test(to) || to.length > 200) return 'Use letters, numbers, colons, dashes or underscores, starting with a letter or number.'
  if (to !== from && def.steps.some((step) => step.id === to)) return `Another step’s id is ${to}.`
  return null
}

const isBinding = (value: Table, key: string) =>
  Object.keys(value).every((each) => each === key || each === 'pointer' || each === 'fallback' || each === 'as')

/** `value` with every reference `from` names reading `to` instead: `${<scope>.from…}` in its strings, and `{ <key> = from }` bindings. */
function retarget(value: unknown, token: (name: string) => string, key: string, from: string, to: string): unknown {
  if (typeof value === 'string') return value.split(token(from)).join(token(to))
  if (Array.isArray(value)) return value.map((item) => retarget(item, token, key, from, to))
  if (!isTable(value)) return value
  const next = Object.fromEntries(Object.entries(value).map(([name, item]) => [name, retarget(item, token, key, from, to)]))
  if (next[key] === from && isBinding(value, key)) next[key] = to
  return next
}

/** The step's id changed, with what waits on it, branches to it, and reads it following. */
export function renameStep(def: WorkflowDef, from: string, to: string): WorkflowDef {
  if (from === to || stepIdProblem(def, from, to)) return def
  const token = (id: string) => `\${steps.${id}.output`
  const steps = def.steps.map((step) => {
    const { id, name, kind, after, branches, ...rest } = step
    return {
      id: id === from ? to : id,
      name,
      kind,
      ...(after ? { after: after.map((parent) => (parent === from ? to : parent)) } : {}),
      ...(branches ? { branches: Object.fromEntries(Object.entries(branches).map(([verdict, target]) => [verdict, target === from ? to : target])) } : {}),
      ...(retarget(rest, token, 'step', from, to) as Partial<WorkflowStepDef>),
    } as WorkflowStepDef
  })
  const outputs = def.outputs?.map((output) => ({ ...output, from: retarget(output.from, token, 'step', from, to) as typeof output.from }))
  return { ...def, steps, ...(outputs ? { outputs } : {}) }
}

type Named = 'inputs' | 'outputs'

const NOUN: Record<Named, string> = { inputs: 'input', outputs: 'output' }

/** Why `to` can't be the new name of one of the workflow's inputs or outputs, or null when it can. */
export function nameProblem(def: Pick<WorkflowDef, Named>, list: Named, from: string, to: string): string | null {
  if (!INPUT_NAME_RE.test(to)) return 'Use letters, numbers and underscores, starting with a letter.'
  if (to !== from && def[list]?.some((each) => each.name === to)) return `Another ${NOUN[list]} is called ${to}.`
  return null
}

/** `stem`, or `stem_2`, `stem_3`… whichever is first not in `taken`. */
export function freeName(taken: Iterable<string>, stem: string): string {
  const names = new Set(taken)
  let name = stem
  for (let n = 2; names.has(name); n++) name = `${stem}_${n}`
  return name
}

/** A list with the item at `index` moved one place up or down. */
export function moved<T>(list: readonly T[], index: number, by: -1 | 1): T[] {
  const next = [...list]
  next.splice(index + by, 0, ...next.splice(index, 1))
  return next
}

/** The input renamed, with every prompt, binding and trigger that reads it following. */
export function renameInput(def: WorkflowDef, from: string, to: string): WorkflowDef {
  if (from === to || nameProblem(def, 'inputs', from, to)) return def
  const token = (name: string) => `\${inputs.${name}}`
  const follow = <T>(value: T): T => retarget(value, token, 'input', from, to) as T
  return {
    ...def,
    inputs: def.inputs?.map((input) => (input.name === from ? { ...input, name: to } : input)),
    steps: def.steps.map(({ id, name, kind, ...rest }) => ({ id, name, kind, ...follow(rest) }) as WorkflowStepDef),
    ...(def.outputs ? { outputs: def.outputs.map((output) => ({ ...output, from: follow(output.from) })) } : {}),
    ...(def.triggers
      ? {
          triggers: def.triggers.map((trigger) =>
            trigger.with ? { ...trigger, with: Object.fromEntries(Object.entries(trigger.with).map(([name, binding]) => [name === from ? to : name, binding])) } : trigger),
        }
      : {}),
  }
}

const empty = (value: unknown) => value === undefined || value === null || value === ''

/** Settings changed, an empty value removing its key. */
export function setSettings(def: WorkflowDef, patch: Partial<Omit<WorkflowDef, 'steps' | 'formatVersion'>>): WorkflowDef {
  const next: Table = { ...def, ...patch }
  for (const [key, value] of Object.entries(patch)) if (empty(value)) delete next[key]
  return next as WorkflowDef
}

/** The workflow's inputs, outputs or triggers replaced, an empty list removing its key. */
export function setList<K extends 'inputs' | 'outputs' | 'triggers'>(def: WorkflowDef, key: K, list: NonNullable<WorkflowDef[K]>): WorkflowDef {
  const next: WorkflowDef = { ...def, [key]: list }
  if (!list.length) delete next[key]
  return next
}

/** The step with `patch` laid over it, an empty value removing its key. */
export function updateStep(def: WorkflowDef, id: string, patch: Partial<WorkflowStepDef>): WorkflowDef {
  return {
    ...def,
    steps: def.steps.map((step) => {
      if (step.id !== id) return step
      const next: Table = { ...step, ...patch }
      for (const [key, value] of Object.entries(patch)) if (empty(value)) delete next[key]
      return next as WorkflowStepDef
    }),
  }
}

/** One of the kind's fields, on the step for a built-in kind or in `with` for a contributed one. Empty removes it. */
export function setStepField(def: WorkflowDef, id: string, fieldId: string, value: unknown): WorkflowDef {
  const step = def.steps.find((each) => each.id === id)
  if (!step) return def
  if (fieldHome(step.kind, fieldId) === 'step') return updateStep(def, id, { [fieldId]: value })
  const table: Table = { ...step.with }
  if (empty(value)) delete table[fieldId]
  else table[fieldId] = value
  return updateStep(def, id, { with: Object.keys(table).length ? table : undefined })
}

/**
 * What a template in the step may read: `${inputs.x}` for each declared input, and `${steps.id.output}` for each step
 * it waits on, directly or not, with `${steps.id.output.field}` for each field its result schema names.
 */
export function references(def: WorkflowDef, id: string, describe?: (kind: string) => StepKindDescription | undefined): string[] {
  const before = ancestors(def, id) ?? new Set<string>()
  return [
    ...(def.inputs ?? []).filter((input) => INPUT_NAME_RE.test(input.name)).map((input) => `\${inputs.${input.name}}`),
    ...def.steps.filter((step) => before.has(step.id)).flatMap((step) => [
      `\${steps.${step.id}.output}`,
      ...schemaFields(step.schema ?? describe?.(step.kind)?.output.schema).map((field) => `\${steps.${step.id}.output.${field}}`),
    ]),
  ]
}

/** The fields an object schema names that a template can spell. */
const schemaFields = (schema: unknown): string[] => {
  const properties = isTable(schema) ? schema.properties : undefined
  return isTable(properties) ? Object.keys(properties).filter((field) => /^[^}.]+$/.test(field)) : []
}
