// The service's MCP endpoint. Claude runs in its own process, so it reaches Gouda's tools over HTTP,
// with a token minted for its session. Each request is answered by a server built for that session.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { McpServer } from '@agentclientprotocol/sdk'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { HttpError } from '@gouda/server/http.ts'
import { DECLINED, GOUDA_SERVER, ToolError, WithImages, type AgentToolAsk, type AgentToolCaller, type AgentTools } from './tools.ts'

export const MCP_PATH = '/mcp'

/** What a session's Claude is started with to reach Gouda's tools, until the access is revoked. */
export type ToolAccess = { mcpServers: McpServer[]; allowedTools: string[]; revoke(): void }

/** Asks the user in the calling session whether one call may run, resolving with whether they allowed it. */
export type Approve = (caller: AgentToolCaller, request: AgentToolAsk, signal: AbortSignal) => Promise<boolean>

const failed = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] })

const asText = (result: unknown): string => (typeof result === 'string' ? result : JSON.stringify(result, null, 2))

const succeeded = (result: unknown): CallToolResult => {
  if (!(result instanceof WithImages)) return { content: [{ type: 'text', text: asText(result) }] }
  return {
    content: [
      { type: 'text', text: asText(result.result) },
      ...result.images.map((image) => ({ type: 'image' as const, mimeType: image.mimeType, data: Buffer.from(image.data).toString('base64') })),
    ],
  }
}

// Claude Code names the tool use each call is for, which is the id its ACP adapter gives the call's row.
const TOOL_USE_ID = 'claudecode/toolUseId'

const unauthorized = () => Response.json({ error: 'unauthorized' }, { status: 401 })

export class McpEndpoint {
  readonly #tools: AgentTools
  readonly #baseUrl: () => string
  readonly #approve: Approve
  readonly #callers = new Map<string, { caller: AgentToolCaller; readOnly: boolean }>()

  constructor(tools: AgentTools, baseUrl: () => string, approve: Approve) {
    this.#tools = tools
    this.#baseUrl = baseUrl
    this.#approve = approve
  }

  /** Mints a token for a session's Claude, and the MCP server entry that carries it. With `readOnly` it reaches only the tools that read. */
  grant(caller: AgentToolCaller, readOnly = false): ToolAccess {
    const token = randomBytes(32).toString('hex')
    this.#callers.set(token, { caller, readOnly })
    return {
      mcpServers: [{ type: 'http', name: GOUDA_SERVER, url: `${this.#baseUrl()}${MCP_PATH}`, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }],
      allowedTools: this.#tools.allowed(readOnly),
      revoke: () => void this.#callers.delete(token),
    }
  }

  async handle(request: Request): Promise<Response> {
    const granted = this.#granted(request.headers.get('authorization') ?? '')
    if (!granted) return unauthorized()
    // Stateless: there is no stream to resume and nothing to end.
    if (request.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { allow: 'POST' } })
    const server = this.#server(granted.caller, granted.readOnly, request.signal)
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
    try {
      await server.connect(transport)
      return await transport.handleRequest(request)
    } finally {
      await server.close()
    }
  }

  #granted(header: string): { caller: AgentToolCaller; readOnly: boolean } | null {
    const presented = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '')
    for (const [token, granted] of this.#callers) {
      const known = Buffer.from(token)
      if (known.length === presented.length && timingSafeEqual(known, presented)) return granted
    }
    return null
  }

  /** `dropped` aborts when Claude stops waiting for the response, which stops the call and takes back any card it raised. */
  #server(caller: AgentToolCaller, readOnly: boolean, dropped: AbortSignal): Server {
    const server = new Server({ name: GOUDA_SERVER, version: '0.1.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.#tools.list(readOnly).map((tool) => {
        const { $schema: _, ...inputSchema } = z.toJSONSchema(tool.input, { io: 'input' }) as { $schema?: string; type: 'object' }
        return { name: tool.name, description: tool.description, inputSchema, annotations: { readOnlyHint: tool.risk === 'read' } }
      }),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
      const tool = this.#tools.get(request.params.name)
      if (!tool) return failed(`Gouda has no tool named ${request.params.name}.`)
      if (readOnly && tool.risk !== 'read') return failed(`${tool.name} changes things, and this session may only look.`)
      const input = tool.input.safeParse(request.params.arguments ?? {})
      if (!input.success) return failed(z.prettifyError(input.error))
      const signal = AbortSignal.any([extra.signal, dropped])
      try {
        const asks = tool.approval === 'ask' && (tool.asks?.(input.data, caller) ?? true)
        if (asks) await tool.beforeAsk?.(input.data, caller)
        const allowed = asks ? tool.asked?.(input.data, caller) ?? input.data : undefined
        if (asks && !(await this.#approve(caller, this.#tools.card(tool, input.data, allowed), signal))) return failed(DECLINED)
        const toolCallId = request.params._meta?.[TOOL_USE_ID]
        return succeeded(await tool.handler(input.data, { ...caller, signal, allowed, ...(typeof toolCallId === 'string' ? { toolCallId } : {}) }))
      } catch (error) {
        if (error instanceof ToolError || error instanceof HttpError) return failed(error.message)
        console.error(error)
        return failed(`${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    return server
  }
}
