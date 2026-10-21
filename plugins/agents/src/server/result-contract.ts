// What a turn asked for a structured result is told, and how its reply is read back.
import { z } from 'zod'
import { pastedContent } from './context.ts'

type JsonSchema = Parameters<typeof z.fromJSONSchema>[0]

/** How many times a turn that ended without its result is told to carry on before it counts as malformed. */
export const MAX_CONTINUATIONS = 2

/** Whether a reply can be checked against the schema at all. */
export function validResultSchema(schema: object): boolean {
  try {
    z.fromJSONSchema(schema as JsonSchema)
    return true
  } catch {
    return false
  }
}

export function promptWithResultContract(prompt: string, schema: object | undefined): string {
  if (!schema) return prompt
  return [
    prompt,
    'Complete the task, then end your final response with exactly one fenced `json` block matching this result schema.',
    'Do not put commentary inside that JSON block.',
    JSON.stringify(schema),
  ].join('\n\n')
}

/** The turn's text: its prompt and result contract, then each piece of material under its label, then the worktree's context. */
export function turnText(prompt: string, schema: object | undefined, context: readonly { label: string; content: string }[], block: string | null): string {
  return [
    promptWithResultContract(prompt, schema),
    ...context.map((item) => `## ${item.label}\n${pastedContent(item.content)}`),
    ...(block ? [block] : []),
  ].join('\n\n')
}

/**
 * Sent when a turn ended without what its caller needs. Claude can end a turn on a progress report,
 * and a caller with nothing to read would otherwise fail on work that was still going.
 */
export function continuationPrompt(schema: object | undefined, mismatch: string | null = null): string {
  if (mismatch) return `Your turn ended with a fenced \`json\` block that doesn't match the result schema:\n\n${mismatch}\n\nReply with one that does.`
  if (schema) return 'Your turn ended before the fenced `json` result block this step needs. If the work is finished, reply with that block. If it is not, carry on and end with the block. If something is blocking you, say what it is.'
  return 'Your turn ended without a final message. If the work is finished, reply with the result. If it is not, carry on. If something is blocking you, say what it is.'
}

/** Why the reply's last fenced `json` block isn't the result: it isn't JSON, or the schema refuses it. Null when there's no block, or it's fine. */
export function blockMismatch(text: string, schema: object | undefined): string | null {
  const block = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)].at(-1)?.[1]?.trim()
  if (!schema || block == null) return null
  let value: unknown
  try {
    value = JSON.parse(block)
  } catch {
    return "It isn't valid JSON."
  }
  try {
    const result = z.fromJSONSchema(schema as JsonSchema).safeParse(value)
    return result.success ? null : z.prettifyError(result.error)
  } catch {
    return null
  }
}

/** The first value in the reply the schema accepts: a fenced `json` block, the whole reply, or the outermost braces or brackets. */
export function parseStructuredResult(text: string, schema: object | undefined): unknown | null {
  if (!schema) return null
  const candidates = [
    ...[...text.matchAll(/```json\s*([\s\S]*?)```/gi)].map((match) => match[1]?.trim() ?? ''),
    text.trim(),
  ]
  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1))
  const firstBracket = text.indexOf('[')
  const lastBracket = text.lastIndexOf(']')
  if (firstBracket >= 0 && lastBracket > firstBracket) candidates.push(text.slice(firstBracket, lastBracket + 1))
  let validator: z.ZodType
  try {
    validator = z.fromJSONSchema(schema as JsonSchema)
  } catch {
    return null
  }
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      const result = validator.safeParse(JSON.parse(candidate))
      if (result.success) return result.data
    } catch {
      // Not JSON. No candidate is trusted until the schema accepts it.
    }
  }
  return null
}
