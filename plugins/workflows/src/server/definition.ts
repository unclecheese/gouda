import type {
  BindingSource,
  ProblemPlace,
  StepField,
  StepKindDescription,
  StepValidationContext,
  WorkflowDef,
  WorkflowInputFor,
  WorkflowInputSchema,
  WorkflowProblem,
  WorkflowStepDef,
  WorkflowValue,
} from '../contract.ts'
import { BINDING_PLACES, hasStructuredOutput } from '../binding-places.ts'
import { BUDGET_LIMITS } from '../budget.ts'
import { readStepField } from '../step-fields.ts'
import { workflowEdges } from '../workflow-edges.ts'
import { bindingProblems, parsePointer } from './bindings.ts'
import { outputProblems } from './outputs.ts'
import { triggerProblems } from './triggers/definition.ts'
import { MAX_CHILDREN } from './tree.ts'

export const TEMPLATE_RE = /\$\{steps\.([^}.]+)\.output((?:\.[^}.]+)*)\}/g
const STEP_TEMPLATE_TOKEN_RE = /\$\{steps\.[^}]*\}/g
export const INPUT_RE = /\$\{inputs\.([^}]+)\}/g
const INPUT_TOKEN_RE = /\$\{inputs\.[^}]*\}/g
/** `${worktree.path}`, `${worktree.branch}` and `${pr.number}`: the worktree the run works in, and its pull request. */
export const PLACE_RE = /\$\{(worktree\.path|worktree\.branch|pr\.number)\}/g
const PLACE_TOKEN_RE = /\$\{(?:worktree|pr)\.[^}]*\}/g
const INPUT_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/

/** What an input `for` an item takes, in words, and the schema types that can hold it. */
const INPUT_FOR: Record<WorkflowInputFor, { what: string; types: readonly WorkflowInputSchema['type'][] }> = {
  pr: { what: 'a pull request', types: ['number', 'string'] },
  issue: { what: 'an issue', types: ['string'] },
}
const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]*$/
const INPUT_TYPES: Record<WorkflowInputSchema['type'], true> = { string: true, number: true, boolean: true }

/** Every transitive predecessor of `id`, or `null` when the walk meets a cycle. */
export function workflowAncestors(edges: ReadonlyMap<string, string[]>, id: string): Set<string> | null {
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

/** The first cycle the graph holds, named the way the error reads: `a → b → a`. */
function findCycle(edges: ReadonlyMap<string, string[]>): string[] | null {
  const state = new Map<string, 'open' | 'closed'>()
  const path: string[] = []
  const walk = (id: string): string[] | null => {
    const seen = state.get(id)
    if (seen === 'closed') return null
    if (seen === 'open') return [...path.slice(path.indexOf(id)), id]
    state.set(id, 'open')
    path.push(id)
    for (const next of edges.get(id) ?? []) {
      const cycle = walk(next)
      if (cycle) return cycle
    }
    path.pop()
    state.set(id, 'closed')
    return null
  }
  for (const id of edges.keys()) {
    const cycle = walk(id)
    if (cycle) return cycle
  }
  return null
}

export type WorkflowValidationCatalog = {
  policies: ReadonlySet<string>
  /** A kind's description, for the host-applied field checks below. A kind it has none for is one nobody provides. */
  describeStepKind?: (kind: string) => StepKindDescription | undefined
  validateStepKind?: (kind: string, step: WorkflowStepDef, context: StepValidationContext) => string[]
}

/** Each step a template reads, by id, with the path to the field it reads, empty for the whole output. */
export function templateReferences(text: string | undefined): { id: string; path: string[]; expression: string }[] {
  if (!text) return []
  return [...text.matchAll(TEMPLATE_RE)].map((match) => ({ id: match[1]!, path: templatePath(match[2]), expression: match[0] }))
}

/** `.a.b` after `output` as its keys. */
export const templatePath = (fields: string | undefined): string[] => (fields ? fields.slice(1).split('.') : [])

/** The JSON pointer a template's field path names. */
export const fieldPointer = (path: readonly string[]): string => path.map((key) => `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('')

export function inputReferences(text: string | undefined): string[] {
  if (!text) return []
  return [...text.matchAll(INPUT_RE)].map((match) => match[1]!)
}

function invalidTemplateExpressions(text: string | undefined): string[] {
  if (!text) return []
  return [
    ...(text.match(STEP_TEMPLATE_TOKEN_RE) ?? []).filter((token) => !/^\$\{steps\.[^}.]+\.output(?:\.[^}.]+)*\}$/.test(token)),
    ...(text.match(INPUT_TOKEN_RE) ?? []).filter((token) => !/^\$\{inputs\.[^}]+\}$/.test(token)),
    ...(text.match(PLACE_TOKEN_RE) ?? []).filter((token) => !/^\$\{(?:worktree\.(?:path|branch)|pr\.number)\}$/.test(token)),
  ]
}

/** Every string a definition may hold a reference in: the prompt and one level of `with`. Anywhere
 *  else, a `${...}` is just text. */
function templatedStrings(step: WorkflowStepDef): (string | undefined)[] {
  return [step.prompt, ...Object.values(step.with ?? {}).filter((value): value is string => typeof value === 'string')]
}

/** Whether a step reads the pull request's number as `${pr.number}`, so the workflow can't run where there's none. */
export const readsPullRequest = (steps: readonly WorkflowStepDef[]): boolean =>
  steps.some((step) => templatedStrings(step).some((text) => text?.includes('${pr.number}')))

/** What is wrong with an input's schema, if anything. */
export function inputSchemaProblem(schema: unknown): string | null {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return 'schema must be an object'
  const { type, enum: choices, ...rest } = schema as Record<string, unknown>
  if (typeof type !== 'string' || !Object.hasOwn(INPUT_TYPES, type)) return 'schema type must be string, number or boolean'
  const extra = Object.keys(rest)
  if (extra.length) return `schema cannot take ${extra.join(', ')}`
  if (choices === undefined) return null
  if (!Array.isArray(choices) || !choices.length) return 'schema enum must list at least one value'
  return choices.every((choice) => typeof choice === type) ? null : `schema enum values must all be ${type}s`
}

/** What is wrong with a value for a valid input schema, if anything. */
export function inputValueProblem(value: WorkflowValue, schema: WorkflowInputSchema): string | null {
  if (typeof value !== schema.type) return `must be a ${schema.type}`
  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) return `must be one of ${schema.enum.join(', ')}`
  return null
}

/** A definition, or the values a run is started with, that can't be used. `message` lists every problem, one per line. */
export class WorkflowValidationError extends Error {
  readonly problems: string[]

  constructor(problems: string[]) {
    super(problems.join('\n'))
    this.problems = problems
  }
}

const positiveInteger = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) > 0

/** What is wrong with a budget, `what` naming it: a limit that isn't positive, or a key that isn't a limit. */
function budgetProblems(what: string, budget: unknown): string[] {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) return [`${what} must be a table`]
  return Object.entries(budget).flatMap(([key, value]) => {
    const limit = BUDGET_LIMITS.find((candidate) => candidate.key === key)
    if (!limit) return [`${what} cannot take ${key}`]
    if (limit.noun) return positiveInteger(value) ? [] : [`${what} ${limit.file} must be a positive integer`]
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? [] : [`${what} ${limit.file} must be a positive number`]
  })
}

/**
 * The checks a description states, applied by the host before the kind's own validator runs. A
 * validator can then assume the shape and check the meaning.
 */
function fieldProblems(label: string, step: WorkflowStepDef, kind: string, fields: readonly StepField[]): { field: string; message: string }[] {
  const errors: { field: string; message: string }[] = []
  for (const field of fields) {
    const fail = (message: string) => errors.push({ field: field.id, message })
    const value = readStepField(step, kind, field.id)
    const missing = value == null || (typeof value === 'string' && !value.trim())
    if (missing) {
      if (field.required) fail(`${label} needs ${field.label.toLowerCase()}`)
      continue
    }
    if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} ${field.label.toLowerCase()} must be a number`)
      else if ((field.min != null && value < field.min) || (field.max != null && value > field.max)) {
        fail(`${label} ${field.label.toLowerCase()} must be between ${field.min ?? '-'} and ${field.max ?? '-'}`)
      }
    } else if (field.type === 'boolean' && typeof value !== 'boolean') {
      fail(`${label} ${field.label.toLowerCase()} must be true or false`)
    } else if (field.type === 'select' && field.options && !field.options.some((option) => option.value === value)) {
      fail(`${label} ${field.label.toLowerCase()} must be one of ${field.options.map((option) => option.value).join(', ')}`)
    }
  }
  return errors
}

/** A qualified kind names the plugin that contributes it. */
export const stepKindPluginId = (kind: string): string | undefined => {
  const separator = kind.indexOf(':')
  return separator > 0 ? kind.slice(0, separator) : undefined
}

/** Why nothing runs a step's kind: the plugin it names doesn't provide it, or no kind has that name. */
export function unknownStepKind(step: Pick<WorkflowStepDef, 'name' | 'kind'>): string {
  const pluginId = stepKindPluginId(step.kind)
  return pluginId
    ? `Step '${step.name}' cannot run. Plugin '${pluginId}' does not provide workflow step '${step.kind}'.`
    : `Step '${step.name}' has unknown kind '${step.kind}'.`
}

export function validateWorkflow(def: WorkflowDef, catalog: WorkflowValidationCatalog): string[] {
  return workflowProblems(def, catalog).map((problem) => problem.message)
}

/** What is wrong with a definition, each problem placed on the step, field, input, output or trigger it's about where it has one. */
export function workflowProblems(def: WorkflowDef, catalog: WorkflowValidationCatalog): WorkflowProblem[] {
  const errors: WorkflowProblem[] = []
  const add = (at: ProblemPlace | undefined, ...messages: string[]) => errors.push(...messages.map((message) => (at ? { message, at } : { message })))
  // A step without an id has nowhere to put its problems.
  const placeOf = (step: WorkflowStepDef, field?: string): ProblemPlace | undefined =>
    typeof step.id !== 'string' ? undefined : field ? { step: step.id, field } : { step: step.id }
  if (def.formatVersion !== 1) add(undefined, 'Incompatible workflow. Set format_version = 1.')
  if (!def.name?.trim()) add(undefined, 'workflow has no name')
  if (!Array.isArray(def.steps) || !def.steps.length) return [...errors, { message: 'workflow has no steps' }]
  if (def.posture != null && def.posture !== 'gated' && def.posture !== 'autonomous') add(undefined, "posture must be 'gated' or 'autonomous'")
  if (def.maxConcurrency != null && (!Number.isSafeInteger(def.maxConcurrency) || def.maxConcurrency < 1 || def.maxConcurrency > 4)) {
    add(undefined, 'max_concurrency must be an integer from 1 to 4')
  }
  if (def.maxChildren != null && (!Number.isSafeInteger(def.maxChildren) || def.maxChildren < 1 || def.maxChildren > MAX_CHILDREN)) {
    add(undefined, `max_children must be an integer from 1 to ${MAX_CHILDREN}`)
  }
  if (def.maxWallTimeMs != null && !positiveInteger(def.maxWallTimeMs)) add(undefined, 'max_wall_time_ms must be a positive integer')
  if (def.budget !== undefined) add(undefined, ...budgetProblems('budget', def.budget))

  const indexes = new Map<string, number>()
  for (const [index, step] of def.steps.entries()) {
    if (!step.name?.trim()) add(placeOf(step, 'name'), `step ${index + 1} has no name`)
    if (typeof step.id !== 'string' || !STEP_ID_RE.test(step.id) || step.id.length > 200) {
      add(placeOf(step, 'id'), `step '${step.name || index + 1}' needs a stable id using letters, numbers, colons, dashes or underscores`)
    } else if (indexes.has(step.id)) add(placeOf(step, 'id'), `step id '${step.id}' is declared more than once`)
    else indexes.set(step.id, index)
  }

  const stepAt = (id: string): WorkflowStepDef | undefined => {
    const index = indexes.get(id)
    return index == null ? undefined : def.steps[index]
  }

  const declaredInputs = new Set<string>()
  const filled = new Map<WorkflowInputFor, string>()
  for (const [index, input] of (def.inputs ?? []).entries()) {
    const name = input?.name ?? ''
    const at = { input: index }
    if (!INPUT_NAME_RE.test(name)) add(at, `input ${index + 1} has an invalid name '${name}'`)
    else if (declaredInputs.has(name)) add(at, `input '${name}' is declared more than once`)
    else declaredInputs.add(name)
    if (input.description != null && typeof input.description !== 'string') add(at, `input '${name}' description must be a string`)
    if (input.required != null && typeof input.required !== 'boolean') add(at, `input '${name}' required must be true or false`)
    if (input.schema) {
      const problem = inputSchemaProblem(input.schema)
      if (problem) add(at, `input '${name}' ${problem}`)
      else if (input.default != null) {
        const invalid = inputValueProblem(input.default, input.schema)
        if (invalid) add(at, `input '${name}' default ${invalid}`)
      }
    } else if (input.default != null && typeof input.default !== 'string') add(at, `input '${name}' default must be a string`)
    if (input.for !== undefined) {
      const takes = INPUT_FOR[input.for as WorkflowInputFor]
      if (!takes) add(at, `input '${name}' for must be "pr" or "issue"`)
      else if (input.schema && !takes.types.includes(input.schema.type)) add(at, `input '${name}' is for ${takes.what}, so it must be ${takes.types.join(' or ')}`)
      else if (filled.has(input.for)) add(at, `input '${name}' is for ${takes.what}, as input '${filled.get(input.for)}' is`)
      else filled.set(input.for, name)
    }
  }

  // The graph. `after` is checked before the cycle walk, because a dangling id would send the walk
  // looking for a step that is not there.
  for (const step of def.steps) {
    for (const id of step.after ?? []) {
      if (id === step.id) add(placeOf(step, 'after'), `step '${step.name}' waits on itself`)
      else if (!indexes.has(id)) add(placeOf(step, 'after'), `step '${step.name}' waits on unknown step '${id}'`)
    }
  }
  const edges = workflowEdges(def.steps)
  const cycle = errors.length ? null : findCycle(edges)
  if (cycle) add(undefined, `workflow '${def.name}' has a cycle: ${cycle.join(' → ')}`)
  const predecessors = new Map<string, Set<string>>(
    def.steps.map((step) => [step.id, (cycle ? null : workflowAncestors(edges, step.id)) ?? new Set<string>()]),
  )
  const after = (id: string): readonly string[] => edges.get(id) ?? []
  const precedes = (candidate: string, step: string): boolean => predecessors.get(step)?.has(candidate) ?? false
  const structured = new Map(def.steps.map((step) => [step.id, hasStructuredOutput(step, catalog.describeStepKind?.(step.kind))]))

  for (const [index, step] of def.steps.entries()) {
    const { kind } = step
    const label = `step '${step.name || index + 1}'`
    const at = (field?: string) => placeOf(step, field)
    const described = catalog.describeStepKind?.(kind)
    if (catalog.describeStepKind && !described) add(at('kind'), unknownStepKind(step))
    if (step.timeoutMs != null && !positiveInteger(step.timeoutMs)) add(at('timeoutMs'), `${label} timeout_ms must be a positive integer`)
    // The description's own checks first, and the kind's validator only when they pass: the
    // contract a validator relies on is "the shape is already right".
    const fieldErrors = described ? fieldProblems(label, step, kind, described.fields) : []
    for (const { field, message } of fieldErrors) add(at(field), message)
    const bindings = (bindingLabel: string, binding: unknown, sources?: readonly BindingSource[]) =>
      bindingProblems(bindingLabel, binding, { inputs: declaredInputs, steps: structured, precedes: (id) => precedes(id, step.id), sources })
    if (!fieldErrors.length) {
      add(at(), ...(catalog.validateStepKind?.(kind, step, {
        label, index, indexes, stepAt, policies: catalog.policies, after, precedes, bindingProblems: bindings,
      }) ?? []))
    }
    if (step.inputs != null && described && !described.runsAgent) add(at('inputs'), `${label} is a '${kind}' step, which cannot take inputs`)
    if (step.isolation != null && described && !described.isolates) add(at('isolation'), `${label} is a '${kind}' step, which can't run in a worktree of its own`)
    if (step.worktree !== undefined && described?.runsAgent) {
      add(at('worktree'), ...bindings(`${label} worktree`, step.worktree, BINDING_PLACES.worktree))
      if (step.isolation === 'worktree') add(at('worktree'), `${label} can't work both in a new worktree and in the one it names`)
    } else if (step.worktree !== undefined && kind !== 'workflow') {
      add(at('worktree'), `${label} is a '${kind}' step, which can't run in a worktree it names`)
    }
    if (step.budget !== undefined) {
      if (described && !described.runsAgent) add(at('budget'), `${label} is a '${kind}' step, which cannot take a budget`)
      else add(at('budget'), ...budgetProblems(`${label} budget`, step.budget))
    }
    const strings = templatedStrings(step)
    for (const expression of strings.flatMap(invalidTemplateExpressions)) {
      add(at(), `${label} has invalid template expression '${expression}'`)
    }
    for (const { id: reference, path, expression } of strings.flatMap(templateReferences)) {
      // A transitive predecessor, not "declared earlier": two roots are not ordered, so a step
      // beside this one may well have run first and still be the wrong thing to read.
      if (!indexes.has(reference)) add(at(), `${label} has invalid template reference '${reference}'`)
      else if (!precedes(reference, step.id)) add(at(), `${label} references '${reference}', which is not one of its predecessors`)
      else if (path.length && !structured.get(reference)) add(at(), `${label} reads a field of '${reference}', which has no structured output`)
      else if (path.length && !parsePointer(fieldPointer(path))) add(at(), `${label} has invalid template expression '${expression}'`)
    }
    for (const reference of strings.flatMap(inputReferences)) {
      if (!declaredInputs.has(reference)) add(at(), `${label} references undeclared input '${reference}'`)
    }
  }
  if (def.outputs != null) {
    if (!Array.isArray(def.outputs)) add(undefined, 'outputs must be a list of [[outputs]] tables')
    else errors.push(...outputProblems(def.outputs, { inputs: declaredInputs, steps: structured }))
  }
  if (def.triggers != null) {
    if (!Array.isArray(def.triggers)) add(undefined, 'triggers must be a list of [[triggers]] tables')
    else errors.push(...triggerProblems(def.triggers, def.inputs ?? [], declaredInputs))
  }
  return errors
}

/**
 * The values a run starts with: the declared default unless the caller supplied one. Refuses a
 * missing required input, a value of the wrong type and a name the definition does not declare, so
 * a bad start is a refusal rather than a prompt with a hole in it.
 */
export function resolveWorkflowInputs(def: WorkflowDef, supplied: Record<string, unknown> | undefined): Record<string, WorkflowValue> {
  const declared = def.inputs ?? []
  const problems: string[] = []
  for (const name of Object.keys(supplied ?? {})) {
    if (!declared.some((input) => input.name === name)) problems.push(`workflow '${def.name}' has no input '${name}'`)
  }
  const resolved: Record<string, WorkflowValue> = {}
  for (const input of declared) {
    const value = supplied && Object.hasOwn(supplied, input.name) ? supplied[input.name] : input.default
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
      if (input.required) {
        problems.push(`workflow '${def.name}' needs a value for input '${input.name}'`)
        continue
      }
      if (value == null) continue
    }
    const problem = inputValueProblem(value as WorkflowValue, input.schema ?? { type: 'string' })
    if (problem) problems.push(`input '${input.name}' ${problem}`)
    else resolved[input.name] = value as WorkflowValue
  }
  if (problems.length) throw new WorkflowValidationError(problems)
  return resolved
}
