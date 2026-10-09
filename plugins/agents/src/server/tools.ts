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

/** How the call reads in the transcript, such as `read` and `note plan`. */
export type AgentToolRow = { verb: string; subject: string }

export type AgentTool<Input = any> = {
  name: string
  /** What Claude reads to decide when to call the tool. */
  description: string
  input: z.ZodType<Input>
  /** Whether the tool only reads, or changes something. */
  risk: 'read' | 'write'
  /** Whether Claude may call it unasked (`auto`, the default), or must ask the user each time (`ask`). */
  approval?: 'auto' | 'ask'
  row(input: Input): AgentToolRow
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
    const row = tool && parsed?.success ? tool.row(parsed.data) : { verb: 'tool', subject: name.replaceAll('_', ' ') }
    return { ...call, title: `${row.verb[0]!.toUpperCase()}${row.verb.slice(1)} ${row.subject}`, verb: row.verb, subject: row.subject }
  }
}

const parseInput = (input: string | undefined): unknown => {
  try {
    return input ? JSON.parse(input) : {}
  } catch {
    return {}
  }
}
