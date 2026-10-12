// Ported from acorn's acpNormalizer (plugins/agents/src/server/drivers/acpNormalizer.ts @ 4311a678e),
// trimmed to what Gouda's transcript renders: no subagent roster or web activity.
import type { CreateElicitationRequest, CreateElicitationResponse, RequestPermissionRequest, SessionConfigOption, SessionModeState, SessionUpdate, ToolCallContent, ToolCallLocation } from '@agentclientprotocol/sdk'
import type { SessionChoice } from '@gouda/protocol/domain.ts'
import type { PlanLimit } from '../contract/limits.ts'
import type { AgentEvent, AgentPermissionOption, AgentToolCall, AgentToolImage } from '../contract/events.ts'
import type { ImageBlock } from './attachments.ts'
import { formElicitationResponse, normalizeFormElicitation } from './formElicitation.ts'
import { diffHunks, hunksText } from './patchText.ts'
import { ASK_OPTIONS, type AgentToolAsk } from './tools.ts'

const permissionKind = (kind: string): AgentPermissionOption['kind'] =>
  kind === 'allow_once' || kind === 'allow_always' || kind === 'reject_once' || kind === 'reject_always' ? kind : 'other'

/** How a permission request for one of Gouda's own tools reads, or null for any other tool. */
export type AskTool = (title: string, rawInput: unknown) => AgentToolAsk | null

export function normalizeAcpPermission(requestId: string, request: RequestPermissionRequest, askTool?: AskTool): AgentEvent {
  const asked = request.toolCall.title ? askTool?.(request.toolCall.title, request.toolCall.rawInput) : null
  const options = request.options.map((option): AgentPermissionOption => ({ id: option.optionId, label: option.name, kind: permissionKind(option.kind) }))
  return {
    type: 'request',
    requestId,
    kind: 'permission',
    ...(asked ?? { title: request.toolCall.title ?? 'Allow tool?', detail: request.toolCall.kind ?? undefined }),
    options: asked ? onceOnly(options) : options,
  }
}

/**
 * The answers about this call alone, labelled as Gouda's own cards are. Claude's labels name the tool
 * by its MCP name, and allowing one of Gouda's tools for good would stop it asking each time.
 */
const onceOnly = (options: AgentPermissionOption[]): AgentPermissionOption[] =>
  options.flatMap((option) => {
    const label = ASK_OPTIONS.find((once) => once.kind === option.kind)?.label
    return label ? [{ ...option, label }] : []
  })

/** The session's permission mode and the ones Claude offers, as a new or loaded session reports them. */
export const normalizeAcpModes = (modes: SessionModeState): AgentEvent => ({
  type: 'permission_mode',
  mode: modes.currentModeId,
  available: modes.availableModes.map(({ id, name, description }) => ({ id, name, ...(description ? { description } : {}) })),
})

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>

const selectOption = (options: SessionConfigOption[], id: string): SelectOption | undefined =>
  options.find((o): o is SelectOption => o.id === id && o.type === 'select')

/** The values a session setting offers, as Gouda lists them. */
export const configChoices = (option: SelectOption): SessionChoice[] =>
  option.options
    .flatMap((o) => ('group' in o ? o.options : [o]))
    .map(({ value, name, description }) => ({ id: value, name, ...(description ? { description } : {}) }))

/** The session's permission mode and the ones Claude offers, as its settings hold them. */
export function acpConfigModes(options: SessionConfigOption[]): SessionModeState | null {
  const mode = selectOption(options, 'mode')
  return mode ? { currentModeId: mode.currentValue, availableModes: configChoices(mode) } : null
}

/** The model and effort a session's settings hold, and the ones Claude offers. A model with no effort levels has no effort setting. */
export function normalizeAcpConfig(options: SessionConfigOption[]): AgentEvent | null {
  const model = selectOption(options, 'model')
  const effort = selectOption(options, 'effort')
  if (!model) return null
  return { type: 'session_config', model: model.currentValue, models: configChoices(model), effort: effort?.currentValue ?? null, efforts: effort ? configChoices(effort) : [] }
}

/** Everything a session's settings say: its permission mode, model and effort. */
export function normalizeAcpSettings(options: SessionConfigOption[]): AgentEvent[] {
  const modes = acpConfigModes(options)
  const config = normalizeAcpConfig(options)
  return [...(modes ? [normalizeAcpModes(modes)] : []), ...(config ? [config] : [])]
}

export function normalizeAcpElicitation(requestId: string, request: CreateElicitationRequest): AgentEvent {
  return normalizeFormElicitation(requestId, {
    message: request.message,
    requestedSchema: 'requestedSchema' in request ? request.requestedSchema : undefined,
  })
}

export function acpElicitationResponse(request: CreateElicitationRequest, resolution: unknown): CreateElicitationResponse {
  return formElicitationResponse({
    message: request.message,
    requestedSchema: 'requestedSchema' in request ? request.requestedSchema : undefined,
  }, resolution) as CreateElicitationResponse
}

// Command output arrives fenced as markdown (```console …```); the transcript shows it as plain text.
function unfenced(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```')) return text
  const firstBreak = trimmed.indexOf('\n')
  return firstBreak < 0 ? text : trimmed.slice(firstBreak + 1, -3).trimEnd()
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value != null && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const toolInput = (rawInput: unknown): string | undefined => {
  const record = asRecord(rawInput)
  if (!record || !Object.keys(record).length) return undefined
  try {
    return JSON.stringify(record, null, 2)
  } catch {
    return undefined
  }
}

/** The path a call is about, for the `verb  path` row: the first location, or a path-ish parameter. */
const toolPath = (update: { locations?: readonly ToolCallLocation[] | null; rawInput?: unknown }): string | undefined => {
  const location = update.locations?.[0]?.path
  if (location) return location
  const input = asRecord(update.rawInput)
  for (const key of ['file_path', 'path', 'notebook_path', 'pattern', 'command', 'url']) {
    const value = input?.[key]
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

/**
 * The file a call reads or writes, and the line it points at: a `file_path` or `notebook_path`
 * parameter, or a location. A search's locations are the folders it searched, so they don't count.
 */
const toolFile = (update: { kind?: string | null; locations?: readonly ToolCallLocation[] | null; rawInput?: unknown }) => {
  const input = asRecord(update.rawInput)
  const named = [input?.file_path, input?.notebook_path].find((value): value is string => typeof value === 'string' && value !== '')
  const location = update.kind === 'search' ? undefined : update.locations?.find((l) => !named || l.path === named)
  const filePath = named ?? location?.path
  return filePath ? { filePath, ...(location?.line != null ? { line: location.line } : {}) } : {}
}

function toolStatus(status: string | null | undefined): AgentToolCall['status'] {
  if (status === 'completed') return 'completed'
  if (status === 'failed') return 'failed'
  if (status === 'pending') return 'pending'
  if (status === 'in_progress') return 'running'
  return undefined
}

// A call's diff blocks as one file change per file. See acorn's acpFileChanges for why a block
// without a matching location is treated as an excerpt.
function acpFileChanges(blocks: readonly ToolCallContent[], locations: readonly ToolCallLocation[], toolCallId: string) {
  const files = new Map<string, { hunks: ReturnType<typeof diffHunks>; added: number; snippet: boolean }>()
  blocks.forEach((block, at) => {
    if (block.type !== 'diff') return
    const file = files.get(block.path) ?? { hunks: [], added: 0, snippet: false }
    files.set(block.path, file)
    const location = locations[at]
    const line = locations.length === blocks.length && location?.path === block.path ? location.line : null
    const hunks = line == null
      ? diffHunks(block.oldText ?? '', block.newText)
      : diffHunks(block.oldText ?? '', block.newText, { old: line - 1 - file.added, new: line - 1 })
    file.hunks.push(...hunks)
    file.added += hunks.reduce((sum, hunk) => sum + hunk.newLines - hunk.oldLines, 0)
    if (line == null && block.oldText != null) file.snippet = true
  })
  return [...files].map(([path, file]) => {
    let additions = 0
    let deletions = 0
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) additions++
        else if (line.startsWith('-')) deletions++
      }
    }
    return { path, patch: hunksText(file.hunks), changeId: toolCallId, snippet: file.snippet, additions, deletions }
  })
}

const LIMIT_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected'])

/** Claude's rate-limit info rides on usage updates: utilization is a 0–1 fraction and resetsAt is in epoch seconds. */
function planLimit(raw: unknown): Omit<PlanLimit, 'at'> | null {
  if (!raw || typeof raw !== 'object') return null
  const info = raw as { status?: unknown; rateLimitType?: unknown; utilization?: unknown; resetsAt?: unknown }
  if (typeof info.status !== 'string' || !LIMIT_STATUSES.has(info.status)) return null
  return {
    window: typeof info.rateLimitType === 'string' ? info.rateLimitType : 'unknown',
    status: info.status as PlanLimit['status'],
    utilization: typeof info.utilization === 'number' ? Math.round(info.utilization * 100) : null,
    resetsAt: typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : null,
  }
}

/** Keeps a tool call's image out of the event, returning what the row refers to it by, or null to drop it. */
export type SaveImage = (image: ImageBlock) => AgentToolImage | null

export function normalizeAcpUpdate(update: SessionUpdate, saveImage?: SaveImage): AgentEvent[] {
  switch (update.sessionUpdate) {
    case 'user_message_chunk':
      return update.content.type === 'text'
        ? [{ type: 'user_message', text: update.content.text, messageId: update.messageId ?? undefined, append: true }]
        : []
    case 'agent_message_chunk':
      return update.content.type === 'text'
        ? [{ type: 'assistant_message', text: update.content.text, messageId: update.messageId ?? undefined, append: true }]
        : []
    case 'agent_thought_chunk':
      return update.content.type === 'text'
        ? [{ type: 'reasoning', text: update.content.text, messageId: update.messageId ?? undefined, append: true }]
        : []
    case 'tool_call':
    case 'tool_call_update': {
      const blocks = update.content ?? []
      const text = blocks
        .flatMap((content) => (content.type === 'content' && content.content.type === 'text' ? [unfenced(content.content.text)] : []))
        .join('\n')
      const images = blocks.flatMap((content) => {
        const saved = content.type === 'content' && content.content.type === 'image' ? saveImage?.(content.content) : null
        return saved ? [saved] : []
      })
      const status = toolStatus(update.status) ?? (update.sessionUpdate === 'tool_call' ? 'pending' : undefined)
      const changes = acpFileChanges(blocks, update.locations ?? [], update.toolCallId)
      const additions = changes.reduce((n, c) => n + c.additions, 0)
      const deletions = changes.reduce((n, c) => n + c.deletions, 0)
      const path = toolPath(update) ?? changes[0]?.path
      return [
        {
          type: 'tool',
          tool: {
            id: update.toolCallId,
            title: update.title ?? '',
            kind: update.kind ?? undefined,
            status,
            input: toolInput(update.rawInput),
            output: text || undefined,
            ...(path ? { path } : {}),
            ...toolFile(update),
            ...(changes.length ? { additions, deletions } : {}),
            ...(images.length ? { images } : {}),
          },
        },
        ...changes.map((c): AgentEvent => ({ type: 'file_change', path: c.path, patch: c.patch, changeId: c.changeId, ...(c.snippet ? { snippet: true } : {}) })),
      ]
    }
    case 'plan':
      return [{ type: 'plan', entries: update.entries.map((entry, index) => ({ id: `plan-${index}`, text: entry.content, status: entry.status })) }]
    case 'usage_update': {
      const limit = planLimit(update._meta?.['_claude/rateLimit'])
      return [
        {
          type: 'usage',
          usage: { contextUsed: update.used, contextSize: update.size, cost: update.cost ? { amount: update.cost.amount, currency: update.cost.currency } : undefined },
        },
        ...(limit ? [{ type: 'plan_limit', limit } as const] : []),
      ]
    }
    case 'available_commands_update':
      return [{
        type: 'commands',
        commands: update.availableCommands.map((c) => ({ name: c.name, description: c.description, ...(c.input && 'hint' in c.input && c.input.hint ? { hint: c.input.hint } : {}) })),
      }]
    case 'session_info_update':
      return update.title ? [{ type: 'session_title', title: update.title }] : []
    case 'current_mode_update':
      return [{ type: 'permission_mode', mode: update.currentModeId }]
    case 'config_option_update':
      return normalizeAcpSettings(update.configOptions)
    default:
      return []
  }
}
