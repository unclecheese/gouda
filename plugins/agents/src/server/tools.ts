// Gouda's own tools for Claude, served to every session over MCP. Plugins contribute them as `agentTools`.
import type { z } from 'zod'
import type { SessionOrigin } from '@gouda/protocol/domain.ts'
import type { AgentPermissionOption, AgentToolCall } from '../contract/events.ts'

/** The MCP server name Claude knows Gouda by, so its tools reach Claude as `mcp__gouda__<name>`. */
export const GOUDA_SERVER = 'gouda'
const PREFIX = `mcp__${GOUDA_SERVER}__`

/** Who is calling: the session whose MCP token came with the call. */
export type AgentToolCaller = { sessionId: string; worktreeId: string; origin: SessionOrigin | null }

export type AgentToolContext = AgentToolCaller & {
  signal: AbortSignal
  /** For a tool that asks, what the user allowed: what `asked` made of this call's input, or the input itself. */
  allowed?: unknown
  /** Claude's own id for the call, the one its transcript row carries, when Claude sent it. */
  toolCallId?: string
}

/**
 * How the call reads in the transcript, such as `read` and `note plan`. `action` is the verb as the user
 * is asked it, such as `reply` where the transcript says `replied`; `verb` when absent.
 */
export type AgentToolRow = { verb: string; subject: string; action?: string }

/** A permission request for one of Gouda's tools, as the user reads it. */
export type AgentToolAsk = { title: string; body?: string }

/** What the user may answer about a call to one of Gouda's tools: that call, and no other. */
export const ASK_OPTIONS: AgentPermissionOption[] = [
  { id: 'allow', label: 'Allow', kind: 'allow_once' },
  { id: 'reject', label: 'Reject', kind: 'reject_once' },
]

/** What Claude is told when the user doesn't allow a call to a tool that asks. */
export const DECLINED = "The user didn't allow this call, so it didn't run. Don't try it again unless they ask you to."

export type AgentTool<Input = any> = {
  name: string
  /** What Claude reads to decide when to call the tool. */
  description: string
  input: z.ZodType<Input>
  /** Whether the tool only reads, or changes something. */
  risk: 'read' | 'write'
  /** Whether it runs unasked (`auto`, the default), or Gouda asks the user before each call (`ask`). */
  approval?: 'auto' | 'ask'
  /** For a tool that asks, whether this call does: every call does without it. One that doesn't runs with no `allowed`. */
  asks?(input: Input, caller: AgentToolCaller): boolean
  /** The call's row, from its input and, once it has finished, what it told Claude. */
  row(input: Input, output?: string): AgentToolRow
  /**
   * What the user is asked to allow, as the fields the card shows: the input by default, or it with whatever
   * the handler would fill in for what Claude left out, or what it would act on. The handler gets it as `allowed`.
   */
  asked?(input: Input, caller: AgentToolCaller): object
  /** Reads what `asked` needs before the user is asked. Throws a `ToolError` to fail the call unasked. */
  beforeAsk?(input: Input, caller: AgentToolCaller): Promise<void>
  /**
   * Returns text, or a value Claude reads as JSON, or either one `WithImages`. Throws a `ToolError` to tell
   * Claude what went wrong.
   */
  handler(input: Input, context: AgentToolContext): unknown
}

/** Declares a tool with its input typed by its schema. */
export const agentTool = <Schema extends z.ZodType>(tool: AgentTool<z.output<Schema>> & { input: Schema }): AgentTool => tool

/** An image a tool shows Claude, which the transcript shows on the call's row too. */
export type ToolImage = { mimeType: string; data: Uint8Array }

/** A tool's result with images beside it: text, or a value Claude reads as JSON. */
export class WithImages {
  readonly result: unknown
  readonly images: readonly ToolImage[]

  constructor(result: unknown, images: readonly ToolImage[]) {
    this.result = result
    this.images = images
  }
}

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

  /** Every tool, or with `readOnly` only those that read. */
  list(readOnly = false): AgentTool[] {
    const tools = [...this.#tools.values()]
    return readOnly ? tools.filter((tool) => tool.risk === 'read') : tools
  }

  get(name: string): AgentTool | undefined {
    return this.#tools.get(name)
  }

  /**
   * Every tool, by the name Claude knows it by, for Claude to call without asking: Gouda asks the user
   * itself about a tool that asks, so the card is the same whatever Claude's permission mode.
   */
  allowed(readOnly = false): string[] {
    return this.list(readOnly).map((tool) => `${PREFIX}${tool.name}`)
  }

  /** A transcript row for one of Gouda's tools, reading like "read note plan" rather than the MCP name. */
  label(call: AgentToolCall): AgentToolCall {
    if (!call.title.startsWith(PREFIX)) return call
    const name = call.title.slice(PREFIX.length)
    const tool = this.get(name)
    const parsed = tool?.input.safeParse(parseInput(call.input))
    const row = tool && parsed?.success ? tool.row(parsed.data, call.output) : { verb: 'tool', subject: name.replaceAll('_', ' ') }
    const shown = tool?.approval === 'ask' ? answered(row, call) : { verb: row.verb, subject: row.subject }
    return { ...call, title: shown.title ?? `${capital(shown.verb)} ${shown.subject}`, verb: shown.verb, subject: shown.subject }
  }

  /** What the user is asked about a call to the tool, reading like "Reply on src/a.ts:4", with what it would post. */
  request(tool: AgentTool, input: unknown, caller: AgentToolCaller): AgentToolAsk {
    return this.card(tool, input, tool.asked?.(input, caller) ?? input)
  }

  /** What the user is asked about a call, from its input and what `asked` made of it. */
  card(tool: AgentTool, input: unknown, asked: unknown): AgentToolAsk {
    const row = tool.row(input)
    const body = posted(asked)
    return { title: `${capital(row.action ?? row.verb)} ${row.subject}`, ...(body ? { body } : {}) }
  }

  /**
   * A permission request Claude raised for one of Gouda's tools, reading as `request` does rather than
   * by the MCP name. Null for any other tool.
   */
  ask(title: string, rawInput: unknown, caller: AgentToolCaller): AgentToolAsk | null {
    if (!title.startsWith(PREFIX)) return null
    const name = title.slice(PREFIX.length)
    const tool = this.get(name)
    const parsed = tool?.input.safeParse(rawInput ?? {})
    if (!tool || !parsed?.success) return { title: capital(name.replaceAll('_', ' ')) }
    return this.request(tool, parsed.data, caller)
  }
}

const capital = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`

/**
 * A call to a tool that asks reads as what it asks to do until it has run, in the past tense once it
 * has, and says so when the user turned it down or it failed.
 */
function answered(row: AgentToolRow, call: AgentToolCall): { verb: string; subject: string; title?: string } {
  const action = row.action ?? row.verb
  if (call.status === 'completed') return { verb: row.verb, subject: row.subject }
  if (call.status !== 'failed') return { verb: action, subject: row.subject }
  if (call.output === DECLINED) return { verb: 'declined', subject: `${action} ${row.subject}`, title: `Declined: ${action} ${row.subject}` }
  return { verb: action, subject: row.subject, title: `Failed: ${action} ${row.subject}` }
}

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
