// Workflow files: `.gouda/workflows/*.toml`, snake case, with nested typed values (a schema, a
// typed default) as JSON in strings because TOML can't hold nulls or mixed arrays.
import { parse } from 'smol-toml'
import { BUDGET_LIMITS } from '../budget.ts'
import type { WorkflowBinding, WorkflowBudget, WorkflowCondition, WorkflowDef, WorkflowInput, WorkflowOutput, WorkflowStepDef, WorkflowTrigger } from '../contract.ts'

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
