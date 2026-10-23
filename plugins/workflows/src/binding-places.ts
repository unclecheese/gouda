// Where a binding sits decides what it may read. Shared by the validator, which holds bindings to it,
// and the editor, which offers nothing else.
import type { BindingSource, StepKindDescription, WorkflowBinding, WorkflowStepDef } from './contract.ts'

export const BINDING_SOURCES: readonly BindingSource[] = ['literal', 'input', 'step', 'item', 'event']

/** The source a well-formed binding reads. */
export const bindingSource = (binding: WorkflowBinding): BindingSource => BINDING_SOURCES.find((source) => Object.hasOwn(binding, source))!

export const BINDING_PLACES = {
  /** A step's own bindings: an If's comparisons and the inputs a Run a workflow step gives its child. */
  step: ['literal', 'input', 'step'],
  /** A For each's titles and the inputs each of its children gets, which may also read the item. */
  forEach: ['literal', 'input', 'step', 'item'],
  /** A For each's list: an earlier step's result. */
  items: ['step'],
  /** The worktree a Run a workflow step's child runs in, or an agent step works in: an earlier step's result. */
  worktree: ['step'],
  /** A workflow's named outputs: any step's result. */
  output: ['step'],
  /** The inputs a trigger fills: a literal or the event. */
  trigger: ['literal', 'event'],
} as const satisfies Record<string, readonly BindingSource[]>

export type BindingPlace = keyof typeof BINDING_PLACES

/**
 * Whether a step binding may read the step: one with a schema of its own, of a kind whose output always
 * has one, or one in a worktree of its own, whose output names it.
 */
export const hasStructuredOutput = (step: Pick<WorkflowStepDef, 'schema' | 'isolation'>, kind: StepKindDescription | undefined): boolean =>
  step.schema != null || kind?.output.schema != null || step.isolation === 'worktree'
