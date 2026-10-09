// Shared by the service, which checks outputs against their schemas, and the editor, which says when one can't be checked.
import { z } from 'zod'

type JsonSchema = Parameters<typeof z.fromJSONSchema>[0]

/** A checker for the JSON schema, or null when it isn't one Gouda can check. */
export function schemaOf(schema: object): z.ZodType | null {
  try {
    return z.fromJSONSchema(schema as JsonSchema)
  } catch {
    return null
  }
}

/** The kinds of value a schema can say a value is. */
export type ValueType = 'string' | 'number' | 'boolean' | 'object' | 'array'

const VALUE_TYPES: ReadonlySet<string> = new Set<ValueType>(['string', 'number', 'boolean', 'object', 'array'])

/** The type the schema gives the value at the JSON pointer, or undefined when it doesn't say. */
export function typeAt(schema: unknown, pointer = ''): ValueType | undefined {
  let at = schema as { type?: unknown; properties?: Record<string, unknown>; items?: unknown; enum?: unknown[] } | undefined
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~')
    const next = at?.properties && Object.hasOwn(at.properties, key) ? at.properties[key] : /^\d+$/.test(key) ? at?.items : undefined
    if (!next || typeof next !== 'object') return undefined
    at = next as typeof at
  }
  const type = at?.type === 'integer' ? 'number' : at?.type
  if (typeof type === 'string' && VALUE_TYPES.has(type)) return type as ValueType
  const first = at?.enum?.[0]
  const enumType = typeof first
  return enumType === 'string' || enumType === 'number' || enumType === 'boolean' ? enumType : undefined
}
