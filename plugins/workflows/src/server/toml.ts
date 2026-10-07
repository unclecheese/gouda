// Workflow files: `.gouda/workflows/*.toml`, snake case, with nested typed values (a schema, a
// typed default) as JSON in strings because TOML can't hold nulls or mixed arrays. The writer is the
// parser's mirror, and what keeps the two honest is a round trip: parse, write, parse again, and the
// two definitions must match.
import { parse, stringify } from 'smol-toml'
import type { WorkflowDef, WorkflowInput, WorkflowStepDef } from '../contract.ts'

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

const table = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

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
    }]
  })
  return inputs.length ? inputs : undefined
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
    maxIterations: typeof raw.max_iterations === 'number' ? raw.max_iterations : undefined,
    branches: parseBranches(raw.branches),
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
    maxWallTimeMs: doc.max_wall_time_ms as number | undefined,
    inputs: parseInputs(doc.inputs),
    steps: rawSteps.map(parseStep),
  }
}

// A prompt is the reason the writer is not a plain `stringify` call. smol-toml writes every string as
// a basic one, so a five-line prompt lands as a single line with `\n` in it. Each multi-line string
// is swapped for a marker before serialising, and the marker's quoted line is replaced afterwards
// with a TOML multi-line literal, which has no escapes at all.
const MARKER = (at: number) => `@@gouda-multiline-${at}@@`
// Anything a literal block cannot hold: its own delimiter, a trailing quote that would run into the
// closing one, or a control character other than tab and the two newline bytes.
// oxlint-disable-next-line no-control-regex
const literalSafe = (value: string) => !value.includes("'''") && !value.endsWith("'") && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)

// Only `undefined` goes. An empty array is not the same as an absent one: `after = []` is how a step
// says it is a root.
const drop = (entries: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined))

const some = <T extends object>(value: T | undefined): T | undefined =>
  value && (Array.isArray(value) ? value.length : Object.keys(value).length) ? value : undefined

const tomlInput = (input: WorkflowInput): Record<string, unknown> =>
  drop({
    name: input.name,
    label: input.label,
    description: input.description,
    required: input.required === true ? true : undefined,
    ...(input.schema
      ? { schema_json: JSON.stringify(input.schema), default_json: input.default === undefined ? undefined : JSON.stringify(input.default) }
      : { default: input.default ?? undefined }),
  })

const tomlStep = (step: WorkflowStepDef): Record<string, unknown> =>
  drop({
    id: step.id,
    name: step.name,
    kind: step.kind,
    after: step.after,
    timeout_ms: step.timeoutMs,
    inputs: step.inputs,
    prompt: step.prompt,
    schema_json: step.schema ? JSON.stringify(step.schema) : undefined,
    policy: step.policy,
    max_iterations: step.maxIterations,
    branches: some(step.branches),
    with: step.with,
  })

/** The definition as the text of a `.gouda/workflows/*.toml` file, ending in a newline. */
export function writeWorkflowToml(def: WorkflowDef): string {
  const blocks: string[] = []
  const mark = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (!value.includes('\n') || !literalSafe(value)) return value
      blocks.push(value)
      return MARKER(blocks.length - 1)
    }
    if (Array.isArray(value)) return value.map(mark)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mark(item)]))
    return value
  }

  const doc = mark(drop({
    format_version: def.formatVersion,
    name: def.name,
    posture: def.posture,
    max_concurrency: def.maxConcurrency,
    max_wall_time_ms: def.maxWallTimeMs,
    inputs: some(def.inputs)?.map(tomlInput),
    steps: def.steps.map(tomlStep),
  }))

  let text = stringify(doc as Record<string, unknown>)
  // A function replacement, because `$'` and `$&` in a prompt are special in a replacement string.
  for (const [at, block] of blocks.entries()) text = text.replace(`"${MARKER(at)}"`, () => `'''\n${block}'''`)
  return text.endsWith('\n') ? text : `${text}\n`
}
