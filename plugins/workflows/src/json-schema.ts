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
