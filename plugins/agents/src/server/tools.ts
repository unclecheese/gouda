// Gouda's own tools for Claude, served to every session over MCP. Plugins contribute them as `agentTools`.
import type { z } from 'zod'
import type { SessionOrigin } from '@gouda/protocol/domain.ts'
import type { AgentToolCall } from '../contract/events.ts'

/** The MCP server name Claude knows Gouda by, so its tools reach Claude as `mcp__gouda__<name>`. */
export const GOUDA_SERVER = 'gouda'
const PREFIX = `mcp__${GOUDA_SERVER}__`

/** Who is calling: the session whose MCP token came with the call. */
export type AgentToolCaller = { sessionId: string; worktreeId: string; origin: SessionOrigin | null }

export type AgentToolContext = AgentToolCaller & { signal: AbortSignal }

/**
 * How the call reads in the transcript, such as `read` and `note plan`. `action` is the verb as the user
 * is asked it, such as `reply` where the transcript says `replied`; `verb` when absent.
 */
export type AgentToolRow = { verb: string; subject: string; action?: string }

/** A permission request for one of Gouda's tools, as the user reads it. */
export type AgentToolAsk = { title: string; body?: string }

export type AgentTool<Input = any> = {
  name: string
  /** What Claude reads to decide when to call the tool. */
  description: string
  input: z.ZodType<Input>
  /** Whether the tool only reads, or changes something. */
  risk: 'read' | 'write'
  /** Whether Claude may call it unasked (`auto`, the default), or must ask the user each time (`ask`). */
  approval?: 'auto' | 'ask'
  /** The call's row, from its input and, once it has finished, what it told Claude. */
  row(input: Input, output?: string): AgentToolRow
  /** What the user is asked to allow: the input with whatever the handler would fill in for what Claude left out. */
  asked?(input: Input, caller: AgentToolCaller): Input
  /** Returns text, or a value Claude reads as JSON. Throws a `ToolError` to tell Claude what went wrong. */
  handler(input: Input, context: AgentToolContext): unknown
}

/** Declares a tool with its input typed by its schema. */
export const agentTool = <Schema extends z.ZodType>(tool: AgentTool<z.output<Schema>> & { input: Schema }): AgentTool => tool

/** A failure Claude is told about in so many words. */
export class ToolError extends Error {}

export class AgentTools {
  readonly #tools = new Map<string, AgentTool>()

  constructor(tools: readonly AgentTool[]) {
    for (const tool of tools) {
      if (this.#tools.has(tool.name)) throw new Error(`Two agent tools are named ${tool.name}.`)
      this.#tools.set(tool.name, tool)
    }
  }

  list(): AgentTool[] {
    return [...this.#tools.values()]
  }

  get(name: string): AgentTool | undefined {
    return this.#tools.get(name)
  }

  /** The tools Claude may call without asking, by the names Claude knows them by. */
  allowed(): string[] {
    return this.list().filter((tool) => (tool.approval ?? 'auto') === 'auto').map((tool) => `${PREFIX}${tool.name}`)
  }

  /** A transcript row for one of Gouda's tools, reading like "read note plan" rather than the MCP name. */
  label(call: AgentToolCall): AgentToolCall {
    if (!call.title.startsWith(PREFIX)) return call
    const name = call.title.slice(PREFIX.length)
    const tool = this.get(name)
    const parsed = tool?.input.safeParse(parseInput(call.input))
    const row = tool && parsed?.success ? tool.row(parsed.data, call.output) : { verb: 'tool', subject: name.replaceAll('_', ' ') }
    return { ...call, title: `${capital(row.verb)} ${row.subject}`, verb: row.verb, subject: row.subject }
  }

  /**
   * A permission request for one of Gouda's tools, reading like "Reply on src/a.ts:4" rather than the
   * MCP name, with what it would post. Null for any other tool.
   */
  ask(title: string, rawInput: unknown, caller: AgentToolCaller): AgentToolAsk | null {
    if (!title.startsWith(PREFIX)) return null
    const name = title.slice(PREFIX.length)
    const tool = this.get(name)
    const parsed = tool?.input.safeParse(rawInput ?? {})
    if (!tool || !parsed?.success) return { title: capital(name.replaceAll('_', ' ')) }
    const input = tool.asked?.(parsed.data, caller) ?? parsed.data
    const row = tool.row(input)
    const body = posted(input)
    return { title: `${capital(row.action ?? row.verb)} ${row.subject}`, ...(body ? { body } : {}) }
  }
}

const capital = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`

/**
 * A tool's input as text to read: each plain field as "Name: value", then `body` as written. Ids are
 * left out, since the title already says what they point at.
 */
function posted(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const { body, ...rest } = input as Record<string, unknown>
  const fields = Object.entries(rest)
    .filter(([key, value]) => !key.endsWith('Id') && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'))
    .map(([key, value]) => `${capital(key.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`))}: ${value === true ? 'yes' : value === false ? 'no' : value}`)
  return [fields.join('\n'), typeof body === 'string' ? body : ''].filter(Boolean).join('\n\n')
}

const parseInput = (input: string | undefined): unknown => {
  try {
    return input ? JSON.parse(input) : {}
  } catch {
    return {}
  }
}
