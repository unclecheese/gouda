// The definition format and the wire shapes the service and renderer share.
import type { CheckNames } from '@gouda/plugin-github/contract.ts'
import type { Usage } from '@gouda/protocol/domain.ts'

export type WorkflowPosture = 'gated' | 'autonomous'

/** The structural JSON schema an input may declare: a string, number or boolean, optionally limited to an enum. */
export type WorkflowInputSchema = {
  type: 'string' | 'number' | 'boolean'
  enum?: Array<string | number | boolean>
}

export type WorkflowValue = string | number | boolean | null

/** Anything JSON can hold: a step's structured output, a binding's value, a named output. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** Where a binding reads from. Each kind of step says which of these its bindings may use. */
export type BindingSource = 'literal' | 'input' | 'step' | 'item' | 'event'

/**
 * A typed value, read from exactly one source. A pointer is RFC 6901, and an absent one reads the
 * whole value. `item` and `event` are the pointer into the For-each item or the trigger's event. A
 * value that isn't there takes `fallback`, and `as` turns what was read into text.
 */
export type WorkflowBinding = (
  | { literal: JsonValue }
  | { input: string; pointer?: string }
  | { step: string; pointer?: string }
  | { item: string }
  | { event: string }
) & { fallback?: JsonValue; as?: 'text' | 'json-text' }

/** How an `if` comparison weighs its sides. `missing` and `present` look at the left side alone. */
export type ConditionOperator = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'contains' | 'in' | 'missing' | 'present'

/** An `if` step's condition: every condition, any condition, or one comparison. Nothing is coerced. */
export type WorkflowCondition =
  | { all: WorkflowCondition[] }
  | { any: WorkflowCondition[] }
  | { left: WorkflowBinding; op: ConditionOperator; right?: WorkflowBinding }

/** One side of a comparison an `if` made: where it read, null for a literal, and the value, absent when it was missing. */
export type ConditionOperand = { from: string | null; value?: JsonValue }

/** A comparison an `if` made. Comparisons a group didn't need aren't made. */
export type ConditionCheck = { op: ConditionOperator; left: ConditionOperand; right?: ConditionOperand; matched: boolean }

/** An `if` step's structured output. `verdict` names the branch it took. */
export type IfOutput = { matched: boolean; verdict: 'true' | 'otherwise'; checks: ConditionCheck[] }

/** `[[outputs]]`: a value the run promises when it ends, read from a step's structured output and checked against `schema`. */
export type WorkflowOutput = {
  name: string
  schema: object
  from: WorkflowBinding
  /** Defaults to true: a missing or invalid value fails the run. */
  required?: boolean
}

/**
 * `[budget]`, or an agent step's `budget`: what its Claude turns may spend before they stop at a safety rail.
 * A turn starts while no limit is reached and counts what it spent once it ends, so steps running side by
 * side can each take a limit over by up to one turn.
 */
export type WorkflowBudget = {
  maxCostUsd?: number
  maxTurns?: number
  /** Tokens read afresh or written to the cache. Cache reads don't count. */
  maxInputTokens?: number
  maxOutputTokens?: number
}

/** What starts a workflow on its own, as a `[[triggers]]` table names it. */
export type WorkflowTriggerOn = 'checks-failed' | 'pr-conflicted' | 'pr-opened' | 'pr-merged' | 'pr-closed' | 'review-requested' | 'review-opened' | 'worktree-created' | 'schedule'

/**
 * `[[triggers]]`: starts the workflow when `on` happens in a worktree whose branch matches one of
 * `branches`, or any branch when there are none. `with` fills the inputs and may read the event.
 * Nothing fires until the trigger is switched on for the project. `id` names it, so its switch and
 * what it fired for stay with it wherever the file moves it; without one, it is known by what it does.
 *
 * A pull request's triggers can narrow which pull requests they fire for: `authors` by login, `draft`
 * true for drafts alone or false for ready ones alone, and `labels` for one that has any of them.
 *
 * `review-requested` fires when a pull request newly asks your review, in the worktree that has it, checked
 * out first when none does, its `branches` matching the pull request's. Like a schedule, it runs the workflow
 * as the default branch has it, never as the pull request does. One from a fork never fires.
 *
 * `review-opened` fires when you check someone else's pull request out to review it, from its page on GitHub
 * or in Gouda, once its worktree is ready, and runs there, never when a workflow checks one out. It runs the
 * workflow as the default branch has it too, its `branches` matching the pull request's.
 *
 * A `schedule` names no branches and exactly one cadence: `every` a duration such as `"30m"`, `daily`
 * a time such as `"09:00"`, or `weekly` a day and time such as `"mon 09:00"`, in `timezone`, an IANA
 * name, or the system's without one.
 */
export type WorkflowTrigger = {
  id?: string
  on: WorkflowTriggerOn
  branches?: string[]
  authors?: string[]
  draft?: boolean
  labels?: string[]
  every?: string
  daily?: string
  weekly?: string
  timezone?: string
  with?: Record<string, WorkflowBinding>
}

// `${inputs.<name>}` reaches it from a prompt and from any string inside `with`.
/** What a workflow can be run on from its menu: a pull request, which fills an input with its number, or an issue, with its identifier. */
export type WorkflowInputFor = 'pr' | 'issue'

export type WorkflowInput = {
  name: string
  label?: string
  schema?: WorkflowInputSchema
  description?: string
  required?: boolean
  default?: WorkflowValue
  /** Fills the input with what the workflow is run on from a pull request's or an issue's menu, which offers only workflows with such an input. */
  for?: WorkflowInputFor
}

export type WorkflowStepDef = {
  id: string
  name: string
  /** A file that names no kind asks an agent; the parser fills that in. */
  kind: string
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
  /** `gate-policy` steps: whether checks still running are waited on. Defaults to true; false checks once. */
  wait?: boolean
  /** `gate-policy` steps: how long checks are waited on before the step fails. Defaults to 60. */
  waitMinutes?: number
  maxIterations?: number
  branches?: Record<string, string>
  /** `workflow` and `for-each` steps: the workflow to run, by id or by file name, the repo's first. */
  workflow?: string
  /** `for-each` steps: the list to run the workflow once per item of, read from an earlier step's structured output. */
  items?: WorkflowBinding
  /** `for-each` steps: the pointer into each item to the string or number that names it, unique in the list. Empty means the item itself. */
  itemKey?: string
  /** `for-each` steps: each child run's title, with `${name}` tokens read through `titleWith`. Defaults to "<workflow>: <key>". */
  title?: string
  titleWith?: Record<string, WorkflowBinding>
  /**
   * Kinds that can work apart only: `worktree` runs the step in a new worktree branched from the run's.
   * Defaults to shared, except on a `for-each` step, whose children each default to a worktree of their own.
   */
  isolation?: 'shared' | 'worktree'
  /**
   * `workflow` steps and kinds that run an agent: the worktree the child runs in, or the agent works in, by id, read
   * from an earlier step's output. Absent means the run's.
   */
  worktree?: WorkflowBinding
  // Kinds that run an agent only.
  budget?: WorkflowBudget
  /** `if` steps: what picks the branch. */
  condition?: WorkflowCondition
  // A contributed kind's own configuration, straight off the file's `[steps.with]` table. The host
  // never looks inside it beyond the checks its `describe` states.
  with?: Record<string, unknown>
}

export type WorkflowDef = {
  formatVersion: 1
  name: string
  posture?: WorkflowPosture
  maxConcurrency?: number
  /** How many child runs a root's whole tree may start. Only the root's counts. */
  maxChildren?: number
  maxWallTimeMs?: number
  budget?: WorkflowBudget
  inputs?: WorkflowInput[]
  outputs?: WorkflowOutput[]
  triggers?: WorkflowTrigger[]
  steps: WorkflowStepDef[]
}

/** Where a definition was found: the worktree's checkout, or the home folder. */
export type WorkflowLayer = 'repo' | 'user'

/** A workflow file: which layer's folder it's in, and its name there without `.toml`. */
export type WorkflowRef = { layer: WorkflowLayer; file: string }

/** A workflow file's id, `<layer>:<file>`, as the merged list and a loaded workflow name it. */
export const refId = (ref: WorkflowRef): string => `${ref.layer}:${ref.file}`

/** A definition as the merged list holds it. `id` is `<layer>:<file>`. */
export type LoadedWorkflow = WorkflowDef & { id: string; layer: WorkflowLayer; file: string }

/** A file that could not be read as a workflow, with the reason. */
export type WorkflowFileError = { id: string; layer: WorkflowLayer; file: string; message: string }

/** `GET /v1/worktrees/:id/workflows`. */
export type WorkflowListing = { workflows: LoadedWorkflow[]; errors: WorkflowFileError[] }

/**
 * Where in a definition a problem is: a step, or one of its fields by the id the inspector edits it
 * under, or an input, output or trigger by its place in its list.
 */
export type ProblemPlace = { step: string; field?: string } | { input: number } | { output: number } | { trigger: number }

/** A problem, with where it is when the checks can say. */
export type WorkflowProblem = { message: string; at?: ProblemPlace }

/**
 * `GET /v1/worktrees/:id/workflow-files/:layer/:file`: a workflow file as the editor opens it. `hash`
 * is the version a save is made against. A file that can't be read has no definition, and its
 * problems say why, as the catalogue would.
 */
export type WorkflowSource = {
  id: string
  layer: WorkflowLayer
  file: string
  path: string
  text: string
  hash: string
  definition: WorkflowDef | null
  problems: string[]
  /** Those of `problems` the checks can place in the definition. */
  placed?: Required<WorkflowProblem>[]
}

/** `POST …/workflow-files/:layer/:file/validate`: unsaved text or a definition, checked as the catalogue checks a file, and written as TOML when it parses. */
export type WorkflowCheck = { definition: WorkflowDef | null; problems: string[]; placed?: Required<WorkflowProblem>[]; toml: string | null }

/** `PUT …/workflow-files/:layer/:file`: the text to write, or a definition to write as TOML, over the version at `baseHash`. */
export type SaveWorkflowSource = { baseHash: string; text?: string; definition?: WorkflowDef }

/**
 * `POST /v1/worktrees/:id/workflow-files`: a new workflow, its file name made from `name`, holding `text`
 * or else the template. With `preview`, the file it would be comes back and nothing is written.
 */
export type CreateWorkflowSource = { layer: WorkflowLayer; name: string; text?: string; preview?: boolean }

/** The body of a save refused because the file changed since its base hash. `current` is null when the file is gone. */
export type WorkflowChanged = { current: WorkflowSource | null }

/**
 * `PUT …/workflow-files/:layer/:file/draft`: unsaved edits to a workflow file. `baseHash` and `base` are
 * the file the edits began from, `text` is the TOML being edited, and `definition` was read from `applied`.
 * `commentsAllowed` says the person has agreed saving them may drop the file's comments.
 */
export type SaveWorkflowDraft = { baseHash: string; base: WorkflowDef | null; definition: WorkflowDef | null; text: string; applied: string; commentsAllowed?: boolean }

/** `GET …/workflow-files/:layer/:file/draft`, null when there's none. A repo file's draft is its worktree's; a personal file's is every worktree's. */
export type WorkflowDraft = SaveWorkflowDraft & { updatedAt: number }

export const MAX_CLAUDE_INSTRUCTION = 4000

/**
 * `POST …/workflow-files/:layer/:file/claude`: what Claude should write. With `toml`, it revises that text;
 * without, it writes a new workflow called `name`, whose file needn't be written yet.
 */
export type WriteWithClaude = { instruction: string; toml?: string; name?: string }

/**
 * What Claude wrote, as its last attempt left it: the TOML, the definition read from it (null when it
 * doesn't parse), what's still wrong with it, what every attempt cost together, and how many there were.
 */
export type WrittenByClaude = { toml: string; definition: WorkflowDef | null; problems: string[]; usage: Usage; attempts: number }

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
  /** What is wrong with a binding this step holds: its shape, an undeclared input, or a step that isn't a
   *  predecessor with structured output. `sources` are the ones it may read, by default literal, input and step. */
  bindingProblems(label: string, binding: unknown, sources?: readonly BindingSource[]): string[]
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
  /** What a missing value means, where it isn't empty. */
  default?: WorkflowValue
  /** Numbers only. Checked by the host before `validate` runs. */
  min?: number
  max?: number
  /** Text kinds only: whether `${inputs.x}` and `${steps.x.output}` are allowed here. Defaults to true
   *  for a prompt field and false everywhere else. */
  templates?: boolean
}

export type StepBodyHint = 'command' | 'query' | 'agent' | 'gate' | 'checks' | 'condition' | 'output' | 'children'

export type StepKindDescription = {
  label: string
  description: string
  icon: string
  /** True for a kind that runs an agent, and so may take `inputs`. */
  runsAgent?: boolean
  /** True for a kind that waits on something other than this machine, such as a person or a child run, or does next to nothing, so it takes no slot. */
  slotless?: boolean
  /** True for a kind whose steps may set `isolation = "worktree"` and work in a new worktree of their own. */
  isolates?: boolean
  /** How the renderer draws the step's detail. Without one it shows the step's output. */
  body?: StepBodyHint
  /** How long, in milliseconds, its step runs before it's stopped when the step sets no `timeout_ms`. Without one, there's no limit. */
  defaultTimeoutMs?: number
  fields: StepField[]
  output: { description: string; schema?: object }
}

export type WorkflowRunStatus = 'running' | 'gated' | 'cancelling' | 'done' | 'completed-with-failures' | 'failed' | 'safety-rail' | 'cancelled'
export type WorkflowStepStatus =
  | 'pending' | 'running' | 'waiting-gate' | 'waiting-children' | 'done' | 'completed-with-failures' | 'failed' | 'skipped' | 'safety-rail' | 'cancelled'

/** What started a run that no person did: which of the workflow's triggers, the event, and what happened, in words. */
export type WorkflowRunTrigger = { triggerId: string; on: WorkflowTriggerOn; cause: string; event: JsonValue }

/** A run as lists show it. `GET /v1/worktrees/:id/workflow-runs` and `GET /v1/workflow-runs` answer these, newest first. */
export type WorkflowRun = {
  id: string
  worktreeId: string
  workflowId: string
  name: string
  status: WorkflowRunStatus
  posture: WorkflowPosture
  /** Present when a trigger started the run. */
  trigger?: WorkflowRunTrigger
  /** Present on a child run: the run at the top of its tree. */
  rootRunId?: string
  error: string | null
  /** What every Claude turn in the run and the runs below it has spent. */
  usage: Usage
  createdAt: number
  updatedAt: number
}

/** One step of a run. Actions and events name it by `stepId`, the definition's id, which is unique within the run. */
export type WorkflowStep = {
  id: string
  runId: string
  idx: number
  stepId: string
  name: string
  kind: string
  status: WorkflowStepStatus
  inputs: unknown
  result: unknown
  structured: unknown
  sessionId: string | null
  iteration: number
  error: string | null
  /** What the step's Claude turns, and those of the child runs it started, have spent across every attempt. */
  usage: Usage
  /** What the step's current attempt has spent, which its own budget holds. A run's detail sets it on a step with a budget. */
  attemptUsage?: Usage
  /**
   * What the step's current attempt has put out so far, its stdout and stderr as they came, up to the last 200,000
   * characters. A run's detail sets it on a running step that has said something, for those who start watching late.
   */
  liveOutput?: string
  /** The worktree an isolated step works in, once it has one. */
  worktreeId?: string
  /** When a step that waits, such as a checks gate, started waiting, kept across restarts. */
  waitingSince?: number
  createdAt: number
  updatedAt: number
}

/** A worktree a run, or a run it started, made for one of its steps. */
export type WorkflowRunWorktree = { id: string; name: string; branch: string }

/** The run and step that started a child run. */
export type WorkflowRunParent = { runId: string; worktreeId: string; name: string; stepId: string; stepName: string }

/** A run one of this run's steps started. `key` is the For-each item's key, null for a single child. */
export type WorkflowChildRun = {
  stepId: string
  key: string | null
  runId: string
  worktreeId: string
  /** The run's name: a For-each item's title. */
  name: string
  status: WorkflowRunStatus
  error: string | null
  /** The output of the step it finished on, cut short. */
  result: string | null
  outputs: Record<string, JsonValue> | null
  usage: Usage
}

/** `GET /v1/workflow-runs/:id`: the run, the definition and inputs it froze when it started, and its steps. */
export type WorkflowRunDetail = WorkflowRun & {
  def: WorkflowDef
  inputs: Record<string, WorkflowValue>
  /** The named outputs, once the run has finished and they checked out. */
  outputs: Record<string, JsonValue> | null
  deadlineAt: number | null
  steps: WorkflowStep[]
  /** Set on a child run. */
  parent: WorkflowRunParent | null
  children: WorkflowChildRun[]
  /** The worktrees the run and the runs it started made for their steps, that aren't archived. */
  worktrees: WorkflowRunWorktree[]
}

/** `POST /v1/workflow-runs/:id/archive-worktrees`: archives the run tree's worktrees, refusing uncommitted changes unless `force`. */
export type ArchiveRunWorktrees = { force?: boolean }

/** `POST /v1/worktrees/:id/workflow-runs`. */
export type StartWorkflowRun = { workflowId: string; inputs?: Record<string, WorkflowValue> }

/** `workflows:run-changed`, on each run status edge, with the run at the top of its tree, itself for a root. */
export type WorkflowRunChanged = { worktreeId: string; runId: string; rootRunId: string; status: WorkflowRunStatus }
/** `workflows:step-changed`, on each step status edge, with the run at the top of its run's tree. */
export type WorkflowStepChanged = { runId: string; rootRunId: string; stepId: string; status: WorkflowStepStatus }
/** `workflows:step-event`: something a running step emitted, such as a chunk of a command's output. */
export type WorkflowStepEventMessage = { runId: string; stepId: string; event: Record<string, unknown> }
/** `workflows:notice`: something a person should hear about, in the words to tell them. `run-failed` also covers a
 *  run that finished with failures or stopped at a limit, and `trigger-skipped` is a trigger that would have started
 *  a run but couldn't. */
export type WorkflowNotice = WorkflowRunNotice | WorkflowNotifyNotice | { worktreeId: string; workflowId: string; kind: 'trigger-skipped'; message: string }
export type WorkflowRunNotice = { worktreeId: string; runId: string; stepId?: string; kind: 'gate' | 'run-done' | 'run-failed' | 'triggered'; message: string }
/** What a `gouda:notify` step says about the worktree it works in: a title, and its body as the message, which may be empty. */
export type WorkflowNotifyNotice = { worktreeId: string; runId: string; stepId: string; kind: 'notify'; title: string; message: string }

/** One child a `for-each` step ran, as its output lists it. */
export type ForEachChild = {
  key: string
  title: string
  runId: string
  worktreeId: string
  status: WorkflowRunStatus
  outputs: Record<string, JsonValue>
  usage: Usage
  error?: string
}

/** A `for-each` step's structured output: every child, in the list's order, and how many finished done. */
export type ForEachOutput = { children: ForEachChild[]; total: number; done: number; failed: number }

/** One trigger of a workflow the worktree can run, and whether it is switched on for the project. */
export type WorkflowTriggerState = {
  workflowId: string
  /** Its `id`, or one made from what it does. */
  triggerId: string
  on: WorkflowTriggerOn
  branches: string[]
  enabled: boolean
  /** Why the workflow can't run here, when it can't. The trigger is skipped until it can. */
  problem: string | null
  /** Where a schedule stands. Only a schedule has it. */
  schedule?: WorkflowScheduleState
  /** The default branch a review request's trigger runs the workflow from, and whether that branch has the trigger. Only a review request's has it. */
  runsFrom?: { branch: string; there: boolean }
}
/**
 * What a schedule's slot came to: claimed while its worktree is made, then started, skipped while the
 * schedule's last run was still going, or couldn't run, with the reason.
 */
export type ScheduleOutcome = 'claimed' | 'started' | 'skipped' | 'couldnt-run'
/** One slot of a schedule: the instant it was due as an ISO string, or `manual:<id>` for one a person ran. */
export type ScheduleSlot = { subject: string; outcome: ScheduleOutcome; runId: string | null; reason: string | null; at: number }
/** A schedule trigger's cadence in words, the zone it runs in, when it next runs, and its last slot. */
export type WorkflowScheduleState = {
  cadence: string
  timezone: string
  /**
   * Null while it's switched off, its project is paused or the default branch doesn't have it, and until
   * the scheduler has counted from when it went on.
   */
  nextDueAt: number | null
  last: ScheduleSlot | null
  /** The instant its `every` slots count from: when the project first switched it on. Null until then. */
  anchorAt: number | null
  /** Whether the project's default branch has this schedule. Schedules run from there, so one it lacks won't run. */
  onDefaultBranch: boolean
  defaultBranch: string
}
/** `GET /v1/worktrees/:id/workflow-triggers/history`: a schedule's slots, newest first, each with the worktree its run is in while that run is kept. */
export type WorkflowScheduleHistory = { slots: (ScheduleSlot & { worktreeId: string | null })[] }
/**
 * `POST /v1/worktrees/:id/workflow-triggers/run-now`: runs a schedule of the worktree's project now. It's
 * refused with `schedule_running` while the schedule's last run is still going, unless `ignoreLive`, and
 * with `not_on_default_branch`, like its history, while only the worktree's branch has the schedule.
 */
export type RunScheduleNow = { workflowId: string; triggerId: string; ignoreLive?: boolean }
/** What `run-now` answers: the slot it claimed, whose outcome the schedule's history shows. */
export type RunScheduleNowResult = { subject: string }
/** `GET /v1/worktrees/:id/workflow-triggers`: the worktree's project's switches, for the workflows the worktree can run. */
export type WorkflowTriggers = { paused: boolean; triggers: WorkflowTriggerState[] }
/** `POST /v1/worktrees/:id/workflow-triggers`: switches one trigger on or off for the worktree's project. */
export type SetWorkflowTrigger = { workflowId: string; triggerId: string; enabled: boolean }
/** `POST /v1/worktrees/:id/workflow-triggers/pause`: stops, or lets back, every trigger in the worktree's project. */
export type PauseWorkflowTriggers = { paused: boolean }
/** `workflows:triggers-changed`, when a project's trigger switches change, or one of its schedules' slots settles. */
export type WorkflowTriggersChanged = { projectId: string }
/** A schedule switched on in a project that isn't paused, by its workflow's name, and when it next runs. */
export type UpcomingSchedule = { workflow: string; projectId: string; at: number }
/**
 * `GET /v1/workflows/summary`, for the menu-bar menu and Home: the live runs at the top of their trees, the schedule
 * that runs next in a project that isn't paused, and every one in the order they run, and whether no project, some or
 * all have paused their triggers.
 */
export type WorkflowsSummary = {
  runs: { id: string; name: string; worktreeId: string }[]
  next: { workflow: string; at: number } | null
  upcoming: UpcomingSchedule[]
  paused: 'none' | 'some' | 'all'
}
/** `POST /v1/workflow-triggers/pause`: stops, or lets back, every trigger in every project. Answers the summary. */
export type PauseAllWorkflowTriggers = { paused: boolean }

/** `POST /v1/workflow-runs/:id/gate`. */
export type WorkflowGateAnswer = { stepId: string; approved: boolean }

/** `GET /v1/workflows/catalog`: every kind the service can run, with the description its form is drawn from. */
export type WorkflowCatalog = { kinds: { id: string; pluginId: string | null; describe: StepKindDescription }[] }

export type WorkflowStepEvent = {
  at: number
  event: Record<string, unknown>
}

/** What a waiting checks gate emits each time it reads the checks and waits on: how they stand on the head commit, and how long it has waited. */
export type ChecksWaitProgress = { type: 'checks'; headSha: string | null; running: number; passed: number; failed: number; waitedMs: number }

/** What a checks gate hands on, passing or failing: the head commit it judged, and every check it saw by name, by how it stands. */
export type ChecksGateOutput = { pass: boolean; headSha: string | null; checks: CheckNames }

/**
 * A Claude turn held to the step's and its run's budgets: refused, with the safety rail's words, when a
 * limit is already reached, or let through to `settle` with what it spent, which says the limit it went
 * over, if any, or to `release` when it never said what it spent. `amend` adds what it turns out to have
 * spent once it has ended.
 */
export type TurnAdmission =
  | { admitted: true; settle(usage: Usage): string | null; release(): void; amend(usage: Partial<Usage>): void }
  | { admitted: false; error: string }

// What a kind's handler gets. Templates in the prompt and in `with` are already rendered, so a
// handler never sees `${...}`.
export type StepHandlerContext = {
  run: WorkflowRun
  step: WorkflowStep
  def: WorkflowStepDef
  renderedPrompt: string
  signal: AbortSignal
  /** The worktree the step works in: its run's, or its own when it's isolated. */
  worktreeId: string
  /** The values this run started with, by declared input name. */
  inputs: Readonly<Record<string, WorkflowValue>>
  /** The outputs of this step's incoming edges, in `after` order, as `${steps.<id>.output}` renders them.
   *  Only steps that finished appear. */
  upstream: readonly { id: string; name: string; output: string }[]
  /** The structured outputs of this step's transitive predecessors that finished, by step id: what a step binding reads. */
  values: Readonly<Record<string, JsonValue>>
  emit(event: WorkflowStepEvent): void
  /** Saves progress on the step's row while it runs, so a step picked back up after a restart resumes
   *  where it was rather than starting over. */
  checkpoint(progress: { iteration?: number; sessionId?: string; waitingSince?: number }): void
  /** Tells the person the step is waiting on them, the way a gate does, such as when Claude asks permission. */
  needsYou(): void
  /** Reserves a Claude turn against the budgets before it starts. Its `settle` adds what it spent to the step and its run. */
  reserveTurn(): TurnAdmission
}

type StepHandlerData = {
  inputs?: unknown
  result?: unknown
  structured?: unknown
  sessionId?: string | null
  handoff?: string
}

export type StepHandlerOutcome =
  | ({ status: 'done' } & StepHandlerData)
  | ({ status: 'failed'; error: string } & StepHandlerData)
  | ({ status: 'safety-rail'; error: string } & StepHandlerData)
  // `inputs` is frozen into the step before it waits, so what a person answers can't move under them.
  | { status: 'waiting-gate'; inputs?: unknown }
  // Only the host's own kinds start child runs, which settle the step when they finish.
  | { status: 'waiting-children' }
  // Only a For-each, some of whose children didn't finish done. It doesn't halt the run.
  | ({ status: 'completed-with-failures'; error: string } & StepHandlerData)
  | { status: 'cancelled'; error?: string }

/** What a handler answers when its signal stopped it. */
export const cancelledOutcome = { status: 'cancelled', error: 'Step cancelled.' } as const satisfies StepHandlerOutcome

export type StepHandler = (ctx: StepHandlerContext) => Promise<StepHandlerOutcome>

/** What a plugin registers on the workflows plugin's handle to add a step kind. */
export type StepKindContribution = { handler: StepHandler; validate?: StepValidator; describe: StepKindDescription }
