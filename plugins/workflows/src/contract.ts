// The definition format and the wire shapes the service and renderer share.

export type WorkflowPosture = 'gated' | 'autonomous'

/** The structural JSON schema an input may declare: a string, number or boolean, optionally limited to an enum. */
export type WorkflowInputSchema = {
  type: 'string' | 'number' | 'boolean'
  enum?: Array<string | number | boolean>
}

export type WorkflowValue = string | number | boolean | null

// `${inputs.<name>}` reaches it from a prompt and from any string inside `with`.
export type WorkflowInput = {
  name: string
  label?: string
  schema?: WorkflowInputSchema
  description?: string
  required?: boolean
  default?: WorkflowValue
}

export type WorkflowStepDef = {
  id: string
  name: string
  kind?: string
  // The steps this one waits on, by id. Absent means the step declared before it; an empty list
  // means a root. Edges are derived from this and never stored.
  after?: string[]
  timeoutMs?: number
  prompt?: string
  schema?: object
  // Agent kinds only. 'append' puts every incoming edge's output after the prompt, 'template'
  // expects the prompt to place `${steps.x.output}` itself, 'none' sends the prompt alone.
  inputs?: 'append' | 'template' | 'none'
  policy?: string
  maxIterations?: number
  branches?: Record<string, string>
  // A contributed kind's own configuration, straight off the file's `[steps.with]` table. The host
  // never looks inside it beyond the checks its `describe` states.
  with?: Record<string, unknown>
}

export type WorkflowDef = {
  formatVersion: 1
  name: string
  posture?: WorkflowPosture
  maxConcurrency?: number
  maxWallTimeMs?: number
  inputs?: WorkflowInput[]
  steps: WorkflowStepDef[]
}

/** Where a definition was found: the worktree's checkout, or the home folder. */
export type WorkflowLayer = 'repo' | 'user'

/** A definition as the merged list holds it. `id` is `<layer>:<file>`. */
export type LoadedWorkflow = WorkflowDef & { id: string; layer: WorkflowLayer; file: string }

/** A file that could not be read as a workflow, with the reason. */
export type WorkflowFileError = { id: string; layer: WorkflowLayer; file: string; message: string }

/** `GET /v1/worktrees/:id/workflows`. */
export type WorkflowListing = { workflows: LoadedWorkflow[]; errors: WorkflowFileError[] }

export type StepValidationContext = {
  label: string
  index: number
  indexes: ReadonlyMap<string, number>
  stepAt(id: string): WorkflowStepDef | undefined
  policies: ReadonlySet<string>
  /** The steps this one waits on, with the "absent means the previous step" rule already applied. */
  after(id: string): readonly string[]
  /** Whether `candidate` runs before `step` on every path, meaning it is a transitive predecessor. */
  precedes(candidate: string, step: string): boolean
}
export type StepValidator = (step: WorkflowStepDef, context: StepValidationContext) => string[]

// What a kind's form looks like, as data, so the host can draw and check it without the
// contributing plugin shipping a component.
export type StepFieldType = 'text' | 'textarea' | 'number' | 'boolean' | 'select' | 'prompt'

export type StepFieldOption = { value: string; label: string; description?: string }

export type StepField = {
  /** The key inside `with`, or the step's own field for a built-in. */
  id: string
  label: string
  type: StepFieldType
  required?: boolean
  hint?: string
  placeholder?: string
  /** A select whose choices are fixed. The host checks the value against them before `validate` runs. */
  options?: StepFieldOption[]
  /** Numbers only. Checked by the host before `validate` runs. */
  min?: number
  max?: number
  /** Text kinds only: whether `${inputs.x}` and `${steps.x.output}` are allowed here. Defaults to true
   *  for a prompt field and false everywhere else. */
  templates?: boolean
}

export type StepKindDescription = {
  label: string
  description: string
  icon: string
  /** True for a kind that runs an agent, and so may take `inputs`. */
  runsAgent?: boolean
  fields: StepField[]
  output: { description: string; schema?: object }
}
