// Workflow files: `.gouda/workflows/*.toml`, snake case, with nested typed values (a schema, a
// typed default) as JSON in strings because TOML can't hold nulls or mixed arrays. The writer is the
// parser's mirror, and what keeps the two honest is a round trip: parse, write, parse again, and the
// two definitions must match.
import { parse } from 'smol-toml'
import { isTable } from '@gouda/core/values.ts'
import { BUDGET_LIMITS } from './budget.ts'
import { SCHEDULE_KEYS } from './cadence.ts'
import { PULL_FILTER_KEYS } from './triggers.ts'
import type { WorkflowBinding, WorkflowBudget, WorkflowCondition, WorkflowDef, WorkflowInput, WorkflowOutput, WorkflowStepDef, WorkflowTrigger } from './contract.ts'

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

const table = (value: unknown): Record<string, unknown> | undefined => (isTable(value) ? value : undefined)

const json = (value: unknown, what: string): unknown => {
  try {
    return JSON.parse(value as string)
  } catch {
    throw new Error(`${what} is not valid JSON`)
  }
}

function parseAfter(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((id): id is string => typeof id === 'string' && !!id.trim()).map((id) => id.trim())
}

function parseInputs(value: unknown): WorkflowInput[] | undefined {
  if (!Array.isArray(value)) return undefined
  const inputs = value.flatMap((item): WorkflowInput[] => {
    const raw = table(item)
    const name = str(raw?.name)
    if (!raw || !name) return []
    const typed = typeof raw.schema_json === 'string'
    return [{
      name,
      label: str(raw.label),
      ...(typed
        ? {
            schema: json(raw.schema_json, `input '${name}' schema_json`) as WorkflowInput['schema'],
            ...(typeof raw.default_json === 'string' ? { default: json(raw.default_json, `input '${name}' default_json`) as WorkflowInput['default'] } : {}),
          }
        : { default: str(raw.default) }),
      description: str(raw.description),
      ...(raw.required === true ? { required: true } : {}),
      ...(raw.for === undefined ? {} : { for: raw.for as WorkflowInput['for'] }),
    }]
  })
  return inputs.length ? inputs : undefined
}

// `from` is passed through as written, so a bad binding is one of the definition's problems, with the
// rest of them, rather than a parse error that hides them.
function parseOutputs(value: unknown): WorkflowOutput[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map((item, index) => {
    const raw = table(item)
    const name = str(raw?.name) ?? ''
    if (!raw) throw new Error(`output ${index + 1} must be a table`)
    return {
      name,
      schema: (typeof raw.schema_json === 'string' ? json(raw.schema_json, `output '${name}' schema_json`) : undefined) as object,
      from: raw.from as WorkflowBinding,
      ...(raw.required !== undefined ? { required: raw.required as boolean } : {}),
    }
  })
}

const BUDGET_KEYS: Record<string, keyof WorkflowBudget> = Object.fromEntries(BUDGET_LIMITS.map((limit) => [limit.file, limit.key]))

// The limits are passed through as written, and a key it doesn't know as it is, for the definition's checks to name.
function parseBudget(value: unknown): WorkflowBudget | undefined {
  const raw = table(value)
  if (!raw) return value as WorkflowBudget | undefined
  return Object.fromEntries(Object.entries(raw).map(([key, limit]) => [Object.hasOwn(BUDGET_KEYS, key) ? BUDGET_KEYS[key]! : key, limit]))
}

// Passed through as written, like an output's `from`, so what's wrong with one is listed with the rest.
function parseTriggers(value: unknown): WorkflowTrigger[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map((item, index) => {
    const raw = table(item)
    if (!raw) throw new Error(`trigger ${index + 1} must be a table`)
    return {
      ...(raw.id !== undefined ? { id: raw.id as string } : {}),
      on: raw.on as WorkflowTrigger['on'],
      ...(raw.branches !== undefined ? { branches: raw.branches as string[] } : {}),
      ...Object.fromEntries(PULL_FILTER_KEYS.filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]])),
      ...Object.fromEntries(SCHEDULE_KEYS.filter((key) => raw[key] !== undefined).map((key) => [key, raw[key] as string])),
      ...(raw.with !== undefined ? { with: raw.with as Record<string, WorkflowBinding> } : {}),
    }
  })
}

function parseBranches(value: unknown): Record<string, string> | undefined {
  const raw = table(value)
  if (!raw) return undefined
  const entries = Object.entries(raw)
  if (!entries.length || entries.some(([, target]) => typeof target !== 'string' || !target.trim())) return undefined
  return Object.fromEntries(entries.map(([verdict, target]) => [verdict, (target as string).trim()]))
}

function parseStep(value: unknown, index: number): WorkflowStepDef {
  const raw = table(value)
  if (!raw) throw new Error(`step ${index + 1} must be a table`)
  const id = str(raw.id)
  const name = str(raw.name) ?? id
  if (!id) throw new Error(`step '${name ?? index + 1}' needs an id. Add a stable id to every [[steps]] table.`)
  let schema: object | undefined
  if (str(raw.schema_json)) {
    const parsed = json(raw.schema_json, `step '${name}' schema_json`)
    if (!table(parsed)) throw new Error(`step '${name}' schema_json must be a JSON object`)
    schema = parsed as object
  }
  const inputs = str(raw.inputs)
  return {
    id,
    name: name!,
    kind: str(raw.kind) ?? 'agent',
    after: parseAfter(raw.after),
    timeoutMs: raw.timeout_ms as number | undefined,
    prompt: str(raw.prompt),
    schema,
    inputs: inputs === 'append' || inputs === 'template' || inputs === 'none' ? inputs : undefined,
    policy: str(raw.policy),
    wait: raw.wait as boolean | undefined,
    waitMinutes: raw.wait_minutes as number | undefined,
    maxIterations: typeof raw.max_iterations === 'number' ? raw.max_iterations : undefined,
    branches: parseBranches(raw.branches),
    budget: parseBudget(raw.budget),
    // As written, for the same reason as an output's `from`.
    condition: raw.condition as WorkflowCondition | undefined,
    workflow: str(raw.workflow),
    // As written, for the same reason as an output's `from`. An empty key is the item itself.
    items: raw.items as WorkflowBinding | undefined,
    itemKey: typeof raw.item_key === 'string' ? raw.item_key.trim() : (raw.item_key as string | undefined),
    title: str(raw.title),
    titleWith: raw.title_with as Record<string, WorkflowBinding> | undefined,
    isolation: raw.isolation as WorkflowStepDef['isolation'],
    worktree: raw.worktree as WorkflowBinding | undefined,
    // Passed through unread: `[steps.with]` belongs to whichever plugin contributed the kind.
    with: table(raw.with),
  }
}

/** A workflow file's text as a definition. Throws with the reason when the file isn't one. */
export function parseWorkflowToml(text: string, file: string): WorkflowDef {
  const doc = parse(text) as Record<string, unknown>
  if (doc.format_version !== 1) throw new Error('Incompatible workflow. Set format_version = 1 before loading it.')
  const rawSteps = Array.isArray(doc.steps) ? doc.steps : []
  if (!rawSteps.length) throw new Error('no [[steps]] declared')
  return {
    formatVersion: 1,
    name: str(doc.name) ?? file,
    posture: doc.posture as WorkflowDef['posture'],
    maxConcurrency: doc.max_concurrency as number | undefined,
    maxChildren: doc.max_children as number | undefined,
    maxWallTimeMs: doc.max_wall_time_ms as number | undefined,
    budget: parseBudget(doc.budget),
    inputs: parseInputs(doc.inputs),
    outputs: parseOutputs(doc.outputs),
    triggers: parseTriggers(doc.triggers),
    steps: rawSteps.map(parseStep),
  }
}

type Fields = Record<string, unknown>

// Only `undefined` goes. An empty array is not the same as an absent one: `after = []` is how a step
// says it is a root.
const drop = (entries: Fields): Fields => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined))

const isSection = (value: unknown): value is Fields => isTable(value) && !(value instanceof Date)

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/
// oxlint-disable-next-line no-control-regex
const BLOCK_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/
// oxlint-disable-next-line no-control-regex
const ESCAPED = /["\\\u0000-\u001f\u007f]/g
const ESCAPES: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\f': '\\f', '\r': '\\r' }

const quoted = (value: string): string =>
  `"${value.replace(ESCAPED, (char) => ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`)}"`

const tomlKey = (key: string) => (/^[A-Za-z0-9_-]+$/.test(key) ? key : quoted(key))

// A single-line string with quotes or backslashes in it, such as a JSON schema, reads better as a
// literal string, which has no escapes, when it holds no apostrophe of its own.
const text = (value: string): string =>
  /["\\]/.test(value) && !value.includes("'") && !CONTROL.test(value) ? `'${value}'` : quoted(value)

function number(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf'
  return String(value)
}

/** A value on one line: an inline table or array, however deep. */
function inline(value: unknown, at: string): string {
  if (value === null) throw new Error(`TOML can’t hold null, which ${at} is`)
  if (typeof value === 'string') return text(value)
  if (typeof value === 'number') return number(value)
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return `[${value.map((item, index) => inline(item, `${at}[${index}]`)).join(', ')}]`
  if (isSection(value)) {
    const entries = Object.entries(drop(value)).map(([key, item]) => `${tomlKey(key)} = ${inline(item, `${at}.${key}`)}`)
    return entries.length ? `{ ${entries.join(', ')} }` : '{}'
  }
  throw new Error(`TOML can’t hold ${typeof value}, which ${at} is`)
}

// A literal block has no escapes, so a prompt's lines and `${…}` land as written. It can't hold its
// own delimiter, a trailing quote that would run into the closing one, a carriage return a reader
// may normalise, or a control character other than tab and newline.
const blockSafe = (value: string) =>
  value.includes('\n') && !value.includes("'''") && !value.endsWith("'") && !BLOCK_CONTROL.test(value)

/** A value as the right side of a `key = …` line: a multi-line string as a literal block, and a list of tables one per line. */
function value(item: unknown, at: string): string {
  if (typeof item === 'string' && blockSafe(item)) return `'''\n${item}'''`
  if (Array.isArray(item) && item.some((entry) => isSection(entry) || Array.isArray(entry)))
    return `[\n${item.map((entry, index) => `  ${inline(entry, `${at}[${index}]`)},\n`).join('')}]`
  return inline(item, at)
}

const keyLines = (fields: Fields, at: string): string[] =>
  Object.entries(drop(fields)).map(([key, item]) => `${tomlKey(key)} = ${value(item, `${at}.${key}`)}`)

/**
 * A table's lines under `header`: its keys, then each of `tables` that holds a table as a section of
 * its own. One that holds anything else, as a file may have written it, stays a key.
 */
function section(header: string, fields: Fields, tables: Fields = {}): string[] {
  const at = header.replace(/[[\]]/g, '')
  const own = Object.entries(drop(tables))
  const sections = own.filter((entry): entry is [string, Fields] => isSection(entry[1]))
  const keys = { ...fields, ...Object.fromEntries(own.filter(([, item]) => !isSection(item))) }
  return [
    header,
    ...keyLines(keys, at),
    ...sections.flatMap(([key, item]) => ['', `[${at}.${key}]`, ...keyLines(item, `${at}.${key}`)]),
  ]
}

const BUDGET_FILE_KEYS: Record<string, string> = Object.fromEntries(BUDGET_LIMITS.map((limit) => [limit.key, limit.file]))

// The mirror of `parseBudget`: known limits under their file keys, anything else as it is.
const tomlBudget = (budget: unknown): unknown =>
  isSection(budget) ? Object.fromEntries(Object.entries(budget).map(([key, limit]) => [Object.hasOwn(BUDGET_FILE_KEYS, key) ? BUDGET_FILE_KEYS[key]! : key, limit])) : budget

const asJson = (item: unknown): string | undefined => (item === undefined ? undefined : JSON.stringify(item))

const tomlInput = (input: WorkflowInput): Fields => ({
  name: input.name,
  label: input.label,
  description: input.description,
  required: input.required === true ? true : undefined,
  for: input.for,
  ...(input.schema ? { schema_json: asJson(input.schema), default_json: asJson(input.default) } : { default: input.default }),
})

const tomlOutput = (output: WorkflowOutput): Fields => ({
  name: output.name,
  schema_json: asJson(output.schema),
  from: output.from,
  required: output.required,
})

const tomlStep = (step: WorkflowStepDef): Fields => ({
  id: step.id,
  name: step.name,
  kind: step.kind,
  after: step.after,
  timeout_ms: step.timeoutMs,
  isolation: step.isolation,
  worktree: step.worktree,
  inputs: step.inputs,
  workflow: step.workflow,
  items: step.items,
  item_key: step.itemKey,
  title: step.title,
  policy: step.policy,
  wait: step.wait,
  wait_minutes: step.waitMinutes,
  max_iterations: step.maxIterations,
  budget: tomlBudget(step.budget),
  prompt: step.prompt,
  schema_json: asJson(step.schema),
})

/** Whether the text has a `#` comment anywhere outside a string, which writing a definition afresh would lose. */
export function hasTomlComments(text: string): boolean {
  let at = 0
  while (at < text.length) {
    const char = text[at]!
    if (char === '#') return true
    if (char !== '"' && char !== "'") {
      at++
      continue
    }
    const close = text.startsWith(char.repeat(3), at) ? char.repeat(3) : char
    at += close.length
    while (at < text.length && !text.startsWith(close, at) && (close.length === 3 || text[at] !== '\n')) at += char === '"' && text[at] === '\\' ? 2 : 1
    at += close.length
  }
  return false
}

/** The definition as the text of a `.gouda/workflows/*.toml` file, ending in a newline. */
export function writeWorkflowToml(def: WorkflowDef): string {
  const budget = tomlBudget(def.budget)
  const blocks = [
    keyLines({
      format_version: def.formatVersion,
      name: def.name,
      posture: def.posture,
      max_concurrency: def.maxConcurrency,
      max_children: def.maxChildren,
      max_wall_time_ms: def.maxWallTimeMs,
      ...(isSection(budget) ? {} : { budget }),
    }, 'workflow'),
    ...(isSection(budget) ? [section('[budget]', budget)] : []),
    ...(def.inputs ?? []).map((input) => section('[[inputs]]', tomlInput(input))),
    ...(def.outputs ?? []).map((output) => section('[[outputs]]', tomlOutput(output))),
    ...(def.triggers ?? []).map((trigger) => section('[[triggers]]', { id: trigger.id, on: trigger.on, branches: trigger.branches, authors: trigger.authors, draft: trigger.draft, labels: trigger.labels, every: trigger.every, daily: trigger.daily, weekly: trigger.weekly, timezone: trigger.timezone }, { with: trigger.with })),
    ...def.steps.map((step) =>
      section('[[steps]]', tomlStep(step), { branches: step.branches, condition: step.condition, title_with: step.titleWith, with: step.with })),
  ]
  return `${blocks.map((lines) => lines.join('\n')).join('\n\n')}\n`
}
