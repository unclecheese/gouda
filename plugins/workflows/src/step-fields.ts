// How the built-in kinds describe themselves, and where each of their fields lands. A contributed
// kind's fields all land in `with`; a built-in kind's are named fields on the step itself.
import type { StepField, StepFieldOption, StepKindDescription } from './contract.ts'

const PROMPT_FIELD: StepField = { id: 'prompt', label: 'Prompt', type: 'prompt', required: true }
// The plain agent step is the one kind whose prompt is optional, because `inputs = "append"` puts
// every incoming edge's output after it.
const OPTIONAL_PROMPT_FIELD: StepField = { ...PROMPT_FIELD, required: false, hint: 'Optional when the step appends its upstream outputs.' }

/** Where a step that can work apart does its work. */
const ISOLATION_FIELD: StepField = {
  id: 'isolation',
  label: 'Worktree',
  type: 'select',
  options: [
    { value: 'shared', label: 'This worktree' },
    { value: 'worktree', label: 'A new worktree', description: 'Branched from this worktree’s branch, and kept when the run ends.' },
  ],
  hint: 'Defaults to this worktree.',
}

/** The policies a `gate-policy` step can name. */
export const POLICY_OPTIONS: readonly StepFieldOption[] = [
  { value: 'checks-green', label: 'Checks are green', description: 'The pull request has checks, and every one of them passed.' },
]

/** What `decide` asks for when its step declares no schema of its own. */
export const VERDICT_SCHEMA = {
  type: 'object',
  properties: { verdict: { type: 'string' }, reason: { type: 'string' } },
  required: ['verdict'],
  additionalProperties: true,
}

/** What a decision without a schema of its own asks for: one of its branches' names as the verdict, and why. */
export function verdictSchema(branches: Record<string, string>) {
  const names = Object.keys(branches)
  if (!names.length) return VERDICT_SCHEMA
  return { ...VERDICT_SCHEMA, properties: { verdict: { type: 'string', enum: names }, reason: { type: 'string', description: 'Why, in a sentence or two.' } } }
}

/** What `if` answers: whether its condition held, the branch that took, and the comparisons it made. */
export const IF_SCHEMA = {
  type: 'object',
  properties: {
    matched: { type: 'boolean' },
    verdict: { type: 'string', enum: ['true', 'otherwise'] },
    checks: { type: 'array' },
  },
  required: ['matched', 'verdict', 'checks'],
}

/** What a `workflow` step hands on: the child run's summary, and its named outputs on their own for bindings to read. */
export const CHILD_RUN_SCHEMA = {
  type: 'object',
  properties: {
    child: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        worktreeId: { type: 'string' },
        status: { type: 'string' },
        result: { type: ['string', 'null'] },
        outputs: { type: 'object' },
        usage: { type: 'object' },
      },
    },
    outputs: { type: 'object' },
  },
  required: ['child', 'outputs'],
}

/** What a `for-each` step hands on: every child run, in the list's order, and how many finished done. */
export const FOR_EACH_SCHEMA = {
  type: 'object',
  properties: {
    children: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          title: { type: 'string' },
          runId: { type: 'string' },
          worktreeId: { type: 'string' },
          status: { type: 'string' },
          outputs: { type: 'object' },
          usage: { type: 'object' },
          error: { type: 'string' },
        },
        required: ['key', 'title', 'runId', 'worktreeId', 'status', 'outputs', 'usage'],
      },
    },
    total: { type: 'number' },
    done: { type: 'number' },
    failed: { type: 'number' },
  },
  required: ['children', 'total', 'done', 'failed'],
}

export const BUILTIN_STEP_DESCRIPTIONS: Readonly<Record<string, StepKindDescription>> = {
  agent: {
    label: 'Ask an agent',
    description: 'Run one agent turn and hand its answer to the steps that wait on it.',
    icon: 'agent',
    runsAgent: true,
    isolates: true,
    body: 'agent',
    fields: [
      OPTIONAL_PROMPT_FIELD,
      { id: 'schema', label: 'Result schema', type: 'textarea', hint: 'JSON Schema. The agent ends its turn with a matching JSON block.' },
      ISOLATION_FIELD,
    ],
    output: {
      description: 'The structured result if the step declared a schema, the final text otherwise. In a worktree of its own, an object with the worktree’s `worktreeId` and `branch`, and the text as `result` when there is no schema.',
    },
  },
  decide: {
    label: 'Ask AI to decide',
    description: 'Ask an agent for one verdict and take the branch it names.',
    icon: 'git-branch',
    runsAgent: true,
    body: 'agent',
    fields: [
      PROMPT_FIELD,
      { id: 'schema', label: 'Result schema', type: 'textarea', hint: 'JSON Schema. Defaults to one string field called verdict.' },
    ],
    output: { description: 'The verdict, and whatever else the schema asked for.', schema: VERDICT_SCHEMA },
  },
  'gate-human': {
    label: 'Wait for a person',
    description: 'Park the run until somebody approves it. An autonomous run passes straight through.',
    icon: 'bell',
    slotless: true,
    body: 'gate',
    fields: [],
    output: { description: 'The approval outcome.' },
  },
  'gate-policy': {
    label: 'Check a policy',
    description: 'Ask a policy for a verdict and fail the run when it says no.',
    icon: 'check',
    slotless: true,
    body: 'checks',
    fields: [
      { id: 'policy', label: 'Policy', type: 'select', required: true, hint: 'The policies Gouda offers, from the catalog.' },
      { id: 'wait', label: 'Wait for running checks', type: 'boolean', default: true, hint: 'On by default. Off checks once, failing on any check still running.' },
      { id: 'waitMinutes', label: 'Wait limit (minutes)', type: 'number', min: 1, max: 1440, placeholder: '60', hint: 'Defaults to 60.' },
    ],
    output: { description: 'Whether the policy passed, the head commit it judged, and the checks it saw by name: passed, failed and still running.' },
  },
  if: {
    label: 'If / otherwise',
    description: 'Check a condition over earlier values and take its true or otherwise branch, with no agent involved.',
    icon: 'git-branch',
    slotless: true,
    body: 'condition',
    fields: [],
    output: { description: 'Whether the condition held, the branch it took, and what it compared.', schema: IF_SCHEMA },
  },
  'ci-loop': {
    label: 'Fix the checks',
    description: 'Re-run an agent until the pull request’s checks go green, or the iteration ceiling stops it.',
    icon: 'refresh',
    runsAgent: true,
    body: 'agent',
    fields: [
      { ...PROMPT_FIELD, required: false },
      { id: 'maxIterations', label: 'Iteration ceiling', type: 'number', min: 1, max: 8, hint: 'Defaults to 3. Never more than 8.' },
    ],
    output: { description: 'Whether the checks went green, and how many iterations it took.' },
  },
  workflow: {
    label: 'Run a workflow',
    description: 'Start another workflow, here or in a new worktree, wait for it to finish, and hand on its outputs.',
    icon: 'workflows',
    slotless: true,
    isolates: true,
    body: 'children',
    fields: [
      { id: 'workflow', label: 'Workflow', type: 'text', required: true, hint: 'A workflow in this project, by file name, such as lint-and-fix.' },
      ISOLATION_FIELD,
    ],
    output: { description: 'The child run’s summary, and its named outputs.', schema: CHILD_RUN_SCHEMA },
  },
  'for-each': {
    label: 'For each',
    description: 'Run another workflow once for each item of a list an earlier step made, each in a new worktree unless it says otherwise, and wait for them all.',
    icon: 'workflows',
    slotless: true,
    isolates: true,
    body: 'children',
    fields: [
      { id: 'workflow', label: 'Workflow', type: 'text', required: true, hint: 'A workflow in this project, by file name, such as fix-test.' },
      { id: 'itemKey', label: 'Item key', type: 'text', hint: 'A JSON pointer into each item to the string or number that names it, such as /id. Empty for the item itself.' },
      { id: 'title', label: 'Title', type: 'text', hint: 'Each child run’s title, with ${name} tokens bound by title_with. Defaults to the workflow’s name and the key.' },
      { ...ISOLATION_FIELD, hint: 'Defaults to a new worktree for each item.' },
    ],
    output: { description: 'Every child run, with its key, title, status, outputs and worktree, and how many finished done.', schema: FOR_EACH_SCHEMA },
  },
}

export const fieldHome = (kind: string, fieldId: string): 'step' | 'with' =>
  BUILTIN_STEP_DESCRIPTIONS[kind]?.fields.some((field) => field.id === fieldId) ? 'step' : 'with'

/** A field's value, wherever it lives. */
export function readStepField(step: { with?: Record<string, unknown> }, kind: string, fieldId: string): unknown {
  return fieldHome(kind, fieldId) === 'with' ? step.with?.[fieldId] : (step as Record<string, unknown>)[fieldId]
}
