import { BINDING_PLACES } from '../binding-places.ts'
import type { StepFieldType, StepHandler, StepKindContribution, StepKindDescription, StepValidator, WorkflowCatalog, WorkflowDef, WorkflowStepDef } from '../contract.ts'
import { BUILTIN_STEP_DESCRIPTIONS, POLICY_OPTIONS } from '../step-fields.ts'
import { parsePointer } from './bindings.ts'
import { conditionProblems } from './conditions.ts'
import { stepKindPluginId, unknownStepKind, type WorkflowValidationCatalog } from './definition.ts'
import { TITLE_NAME_RE, titleProblems } from './roster.ts'
import type { WorkflowGraph } from './store.ts'

export const BUILTIN_STEP_KINDS = ['agent', 'decide', 'if', 'gate-human', 'gate-policy', 'ci-loop', 'workflow', 'for-each'] as const
export type BuiltinStepKind = (typeof BUILTIN_STEP_KINDS)[number]
export const BUILTIN_POLICIES = POLICY_OPTIONS.map((option) => option.value)

export const BUILTIN_STEP_VALIDATORS: Partial<Record<BuiltinStepKind, StepValidator>> = {
  'gate-policy': (step, { label, policies }) => {
    if (!step.policy) return [`${label} has no policy`]
    return policies.has(step.policy) ? [] : [`${label} names unknown policy '${step.policy}'`]
  },
  // Each round's turn reads the failing checks and nothing else, so there is nothing for `inputs` to choose.
  'ci-loop': (step, { label }) => (step.inputs == null ? [] : [`${label} is a 'ci-loop' step, which cannot take inputs`]),
  decide: (step, { label, indexes, precedes }) => {
    const errors: string[] = []
    if (!step.branches || !Object.keys(step.branches).length) errors.push(`${label} has no branches`)
    for (const [verdict, target] of Object.entries(step.branches ?? {})) {
      // A target has to wait on the decision, directly or through the steps between them, or it
      // would start beside it and the verdict would arrive too late to matter.
      if (!indexes.has(target)) errors.push(`${label} branch '${verdict}' has invalid target '${target}'`)
      else if (!precedes(step.id, target)) errors.push(`${label} branch '${verdict}' target '${target}' does not wait on ${label}`)
    }
    return errors
  },
  if: (step, { label, indexes, precedes, bindingProblems }) => {
    const errors = conditionProblems(label, step.condition, (where, binding) => bindingProblems(where, binding))
    const branches = step.branches ?? {}
    for (const verdict of Object.keys(branches)) {
      if (verdict !== 'true' && verdict !== 'otherwise') errors.push(`${label} branch '${verdict}' must be 'true' or 'otherwise'`)
    }
    for (const verdict of ['true', 'otherwise']) {
      const target = branches[verdict]
      if (!target) errors.push(`${label} needs a '${verdict}' branch`)
      else if (!indexes.has(target)) errors.push(`${label} branch '${verdict}' has invalid target '${target}'`)
      else if (!precedes(step.id, target)) errors.push(`${label} branch '${verdict}' target '${target}' does not wait on ${label}`)
    }
    return errors
  },
  // Which workflow, and whether it takes these inputs, is the tree's to check: it needs the catalogue.
  workflow: (step, { label, bindingProblems }) => {
    const errors = Object.entries(step.with ?? {}).flatMap(([name, binding]) => bindingProblems(`${label} input '${name}'`, binding))
    if (step.worktree === undefined) return errors
    errors.push(...bindingProblems(`${label} worktree`, step.worktree, BINDING_PLACES.worktree))
    if (step.isolation === 'worktree') errors.push(`${label} can't run its child both in a new worktree and in the one it names`)
    return errors
  },
  'for-each': (step, { label, bindingProblems }) => {
    const errors = step.items === undefined
      ? [`${label} needs items, such as { step = "plan", pointer = "/tests" }`]
      : bindingProblems(`${label} items`, step.items, BINDING_PLACES.items)
    if (step.itemKey === undefined) errors.push(`${label} needs an item key, such as "/id"`)
    else if (!parsePointer(step.itemKey)) errors.push(`${label} item key '${String(step.itemKey)}' is not a valid JSON pointer`)
    const titleWith = step.titleWith ?? {}
    if (typeof titleWith !== 'object' || Array.isArray(titleWith)) errors.push(`${label} title_with must be a table of bindings`)
    else {
      for (const [name, binding] of Object.entries(titleWith)) {
        if (!TITLE_NAME_RE.test(name)) errors.push(`${label} title_with has invalid name '${name}'`)
        errors.push(...bindingProblems(`${label} title '${name}'`, binding, BINDING_PLACES.forEach))
      }
      errors.push(...titleProblems(label, step.title, new Set(Object.keys(titleWith))))
    }
    for (const [name, binding] of Object.entries(step.with ?? {})) errors.push(...bindingProblems(`${label} input '${name}'`, binding, BINDING_PLACES.forEach))
    return errors
  },
}

/** What a kind brings: its description, optionally a validator, and the handler that runs it. A kind
 *  without a handler can be checked but not run. */
export type StepKindEntry = { describe: StepKindDescription; validate?: StepValidator; handler?: StepHandler }

export const builtinStepKinds = (handlers: Partial<Record<BuiltinStepKind, StepHandler>> = {}): Map<string, StepKindEntry> =>
  new Map(BUILTIN_STEP_KINDS.map((kind) => [kind, { describe: BUILTIN_STEP_DESCRIPTIONS[kind]!, validate: BUILTIN_STEP_VALIDATORS[kind], handler: handlers[kind] }]))

const FIELD_TYPES: Record<StepFieldType, true> = { text: true, textarea: true, number: true, boolean: true, select: true, prompt: true }

/** What is wrong with a contribution's shape, checked when it is registered. */
export function stepKindContributionProblems(value: unknown): string[] {
  if (!value || typeof value !== 'object') return ['contribution must be an object']
  const contribution = value as Partial<StepKindContribution>
  const description = contribution.describe as Partial<StepKindDescription> | undefined
  const problems: string[] = []
  if (typeof contribution.handler !== 'function') problems.push('handler must be a function')
  if (contribution.validate !== undefined && typeof contribution.validate !== 'function') problems.push('validate must be a function')
  if (!description || typeof description !== 'object') return [...problems, 'describe is required']
  for (const field of ['label', 'icon', 'description'] as const) {
    if (typeof description[field] !== 'string' || !description[field].trim()) problems.push(`describe.${field} is required`)
  }
  if (!Array.isArray(description.fields)) problems.push('describe.fields must be an array')
  else {
    const ids = new Set<string>()
    description.fields.forEach((field, index) => {
      if (!field || typeof field !== 'object' || typeof field.id !== 'string' || !field.id.trim()
        || typeof field.label !== 'string' || !field.label.trim() || !Object.hasOwn(FIELD_TYPES, field.type)) {
        problems.push(`describe.fields[${index}] needs an id, label, and supported type`)
      } else if (ids.has(field.id)) problems.push(`describe.fields has duplicate id '${field.id}'`)
      else ids.add(field.id)
    })
  }
  if (!description.output || typeof description.output.description !== 'string' || !description.output.description.trim()) {
    problems.push('describe.output.description is required')
  }
  const timeout = description.defaultTimeoutMs
  if (timeout !== undefined && !(Number.isSafeInteger(timeout) && timeout > 0)) problems.push('describe.defaultTimeoutMs must be a positive whole number')
  return problems
}

/**
 * Adds another plugin's kind. Its id names the plugin, `<pluginId>:<entryId>`, so a workflow file
 * says which plugin runs the step and two plugins can't shadow each other.
 */
export function registerStepKind(kinds: Map<string, StepKindEntry>, id: string, contribution: StepKindContribution): void {
  if (!stepKindPluginId(id) || id.endsWith(':')) throw new Error(`Step kind '${id}' needs a plugin prefix, as in 'terminal:command'.`)
  if (kinds.has(id)) throw new Error(`Step kind '${id}' is already registered.`)
  const problems = stepKindContributionProblems(contribution)
  if (problems.length) throw new Error(`Step kind '${id}' can't be registered: ${problems.join('; ')}`)
  kinds.set(id, { describe: contribution.describe, validate: contribution.validate, handler: contribution.handler })
}

/** Why a step can't run on this service, naming its kind, or null when the kind has a handler. */
export function stepUnavailable(def: WorkflowStepDef, lookup: (kind: string) => StepKindEntry | undefined): string | null {
  const entry = lookup(def.kind)
  if (entry?.handler) return null
  return entry ? `Step '${def.name}' cannot run. Workflow step '${def.kind}' is not available.` : unknownStepKind(def)
}

/** Why each step of a workflow, or of the child workflows in its tree, that can't run on this service can't. */
export const unavailableSteps = (workflow: Pick<WorkflowDef, 'steps'>, kinds: ReadonlyMap<string, StepKindEntry>, graph: WorkflowGraph = {}): string[] =>
  [workflow, ...Object.values(graph)].flatMap((each) => each.steps.flatMap((step) => stepUnavailable(step, (kind) => kinds.get(kind)) ?? []))

export const workflowCatalog = (kinds: ReadonlyMap<string, StepKindEntry>): WorkflowCatalog => ({
  kinds: [...kinds].map(([id, entry]) => ({ id, pluginId: stepKindPluginId(id) ?? null, describe: entry.describe })),
})

/** The catalog a definition is checked against: every kind the service knows, and its policies. */
export function validationCatalog(kinds: ReadonlyMap<string, StepKindEntry>): WorkflowValidationCatalog {
  return {
    policies: new Set<string>(BUILTIN_POLICIES),
    describeStepKind: (kind) => kinds.get(kind)?.describe,
    validateStepKind: (kind, step, context) => kinds.get(kind)?.validate?.(step, context) ?? [],
  }
}
