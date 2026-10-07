import type { StepKindDescription, StepValidator } from '../contract.ts'
import { BUILTIN_STEP_DESCRIPTIONS } from '../step-fields.ts'
import type { WorkflowValidationCatalog } from './definition.ts'

export const BUILTIN_STEP_KINDS = ['agent', 'decide', 'gate-human', 'gate-policy', 'ci-loop'] as const
export const BUILTIN_POLICIES = ['checks-green'] as const

export const BUILTIN_STEP_VALIDATORS: Partial<Record<(typeof BUILTIN_STEP_KINDS)[number], StepValidator>> = {
  'gate-policy': (step, { label, policies }) => {
    if (!step.policy) return [`${label} has no policy`]
    return policies.has(step.policy) ? [] : [`${label} names unknown policy '${step.policy}'`]
  },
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
}

/** What a kind brings to definition checks: its description and, optionally, a validator. */
export type StepKindEntry = { describe: StepKindDescription; validate?: StepValidator }

export const builtinStepKinds = (): Map<string, StepKindEntry> =>
  new Map(BUILTIN_STEP_KINDS.map((kind) => [kind, { describe: BUILTIN_STEP_DESCRIPTIONS[kind]!, validate: BUILTIN_STEP_VALIDATORS[kind] }]))

/** The catalog a definition is checked against: every kind the service knows, and its policies. */
export function validationCatalog(kinds: ReadonlyMap<string, StepKindEntry>): WorkflowValidationCatalog {
  return {
    stepKinds: new Set(kinds.keys()),
    policies: new Set<string>(BUILTIN_POLICIES),
    describeStepKind: (kind) => kinds.get(kind)?.describe,
    validateStepKind: (kind, step, context) => kinds.get(kind)?.validate?.(step, context) ?? [],
  }
}
