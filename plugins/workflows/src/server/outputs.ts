// `[[outputs]]`: the values a run promises its caller, checked when it has nothing left to do.
import { z } from 'zod'
import { BINDING_PLACES } from '../binding-places.ts'
import type { JsonValue, WorkflowDef, WorkflowOutput, WorkflowStep, WorkflowStepStatus } from '../contract.ts'
import { FINISHED_STEP } from '../statuses.ts'
import { bindingProblems, MISSING, readBinding, stepValues, type BindingScope } from './bindings.ts'

type JsonSchema = Parameters<typeof z.fromJSONSchema>[0]

const OUTPUT_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/

// A step stopped at a limit after its turn kept what the turn put out, which a run cut short reports.
const PARTIAL_STEP: ReadonlySet<WorkflowStepStatus> = new Set([...FINISHED_STEP, 'safety-rail'])

function schemaOf(schema: object): z.ZodType | null {
  try {
    return z.fromJSONSchema(schema as JsonSchema)
  } catch {
    return null
  }
}

/** What is wrong with a definition's outputs. Each reads a step, any step, with structured output. */
export function outputProblems(outputs: readonly WorkflowOutput[], scope: Omit<BindingScope, 'precedes' | 'sources'>): string[] {
  const errors: string[] = []
  const names = new Set<string>()
  for (const [index, output] of outputs.entries()) {
    const name = output?.name ?? ''
    if (!OUTPUT_NAME_RE.test(name)) errors.push(`output ${index + 1} has an invalid name '${name}'`)
    else if (names.has(name)) errors.push(`output '${name}' is declared more than once`)
    else names.add(name)
    const label = `output '${name || index + 1}'`
    if (!output.schema || typeof output.schema !== 'object' || Array.isArray(output.schema)) errors.push(`${label} needs a schema`)
    else if (!schemaOf(output.schema)) errors.push(`${label} schema is not a JSON schema Gouda can check`)
    if (output.required != null && typeof output.required !== 'boolean') errors.push(`${label} required must be true or false`)
    errors.push(...bindingProblems(`${label} from`, output.from, { ...scope, sources: BINDING_PLACES.output }))
  }
  return errors
}

/**
 * A finished run's outputs, read from its steps. Throws naming the first required output that is
 * missing or doesn't match its schema. An optional one that is either is left out, and with `partial`,
 * for a run that stopped short, so is a required one. Null when the workflow declares none.
 */
export function collectOutputs(def: WorkflowDef, rows: readonly WorkflowStep[], partial = false): Record<string, JsonValue> | null {
  if (!def.outputs?.length) return null
  const steps = stepValues(rows, undefined, partial ? PARTIAL_STEP : FINISHED_STEP)
  const outputs: Record<string, JsonValue> = {}
  for (const output of def.outputs) {
    const required = output.required !== false && !partial
    const value = readBinding(output.from, { steps })
    if (value === MISSING) {
      if (required) throw new Error(`Output '${output.name}' is missing.`)
      continue
    }
    const checked = schemaOf(output.schema)?.safeParse(value)
    if (checked?.success) outputs[output.name] = value
    else if (required) {
      const issue = checked?.error.issues[0]
      const where = issue?.path.length ? ` at /${issue.path.join('/')}` : ''
      throw new Error(`Output '${output.name}' doesn't match its schema${issue ? `${where}: ${issue.message}` : ''}.`)
    }
  }
  return outputs
}
