import type { Usage } from '@gouda/protocol/domain.ts'
import type { AgentEvent, AgentEventRecord, AgentPlanEntry, AgentToolCall, PromptFile } from '../contract/events.ts'
import type { GlanceTool } from '../contract/glance.ts'

export type RequestEvent = Extract<AgentEvent, { type: 'request' }>

export type AgentItem =
  | { kind: 'text'; key: number; text: string }
  | { kind: 'reasoning'; key: number; text: string }
  | { kind: 'tools'; key: number; tools: AgentToolCall[] }
  | { kind: 'plan'; key: number; entries: AgentPlanEntry[] }
  | { kind: 'request'; key: number; request: RequestEvent }
  | { kind: 'error'; key: number; message: string }
  | { kind: 'notice'; key: number; message: string }

export type Block =
  | { kind: 'user'; key: number; at: number; text: string; files?: PromptFile[] }
  | { kind: 'agent'; key: number; at: number; items: AgentItem[]; endedAt: number | null; usage?: Usage }

/** Folds transcript rows into the YOU / CLAUDE blocks the transcript draws. */
export function toBlocks(records: readonly AgentEventRecord[]): Block[] {
  const blocks: Block[] = []
  let agent: Extract<Block, { kind: 'agent' }> | null = null
  const agentBlock = (record: AgentEventRecord) => {
    if (!agent) {
      agent = { kind: 'agent', key: record.seq, at: record.at, items: [], endedAt: null }
      blocks.push(agent)
    }
    return agent
  }

  for (const record of records) {
    const event = record.event
    switch (event.type) {
      case 'user_message':
        agent = null
        blocks.push({ kind: 'user', key: record.seq, at: record.at, text: event.text, ...(event.files?.length ? { files: event.files } : {}) })
        break
      case 'assistant_message':
        if (event.text.trim()) agentBlock(record).items.push({ kind: 'text', key: record.seq, text: event.text })
        break
      case 'reasoning':
        if (event.text.trim()) agentBlock(record).items.push({ kind: 'reasoning', key: record.seq, text: event.text })
        break
      case 'tool': {
        const block = agentBlock(record)
        const last = block.items.at(-1)
        if (last?.kind === 'tools') last.tools.push(event.tool)
        else block.items.push({ kind: 'tools', key: record.seq, tools: [event.tool] })
        break
      }
      case 'plan':
        agentBlock(record).items.push({ kind: 'plan', key: record.seq, entries: event.entries })
        break
      case 'request':
        agentBlock(record).items.push({ kind: 'request', key: record.seq, request: event })
        break
      case 'error':
        agentBlock(record).items.push({ kind: 'error', key: record.seq, message: event.message })
        break
      case 'diagnostic':
        agentBlock(record).items.push({ kind: 'notice', key: record.seq, message: event.message })
        break
      case 'turn_completed': {
        if (event.stopReason === 'cancelled') agentBlock(record).items.push({ kind: 'notice', key: record.seq, message: 'Interrupted.' })
        const ended = agent as Extract<Block, { kind: 'agent' }> | null
        if (ended) {
          ended.endedAt = record.at
          ended.usage = event.usage
        }
        agent = null
        break
      }
    }
  }
  return blocks
}

const sameItem = (a: AgentItem, b: AgentItem): boolean => {
  if (a.kind !== b.kind || a.key !== b.key) return false
  switch (a.kind) {
    case 'text':
    case 'reasoning':
      return a.text === (b as typeof a).text
    case 'tools': {
      const tools = (b as typeof a).tools
      return a.tools.length === tools.length && a.tools.every((tool, index) => tool === tools[index])
    }
    case 'plan':
      return a.entries === (b as typeof a).entries
    case 'request':
      return a.request === (b as typeof a).request
    case 'error':
    case 'notice':
      return a.message === (b as typeof a).message
  }
}

/**
 * `next`, with each block and item that reads the same as in `previous` kept as the object it was there, so a
 * transcript redraws only what changed. Records are compared by identity, as the transcript store replaces one it updates.
 */
export function reuseBlocks(previous: readonly Block[], next: Block[]): Block[] {
  const before = new Map(previous.map((block) => [block.key, block]))
  return next.map((block) => {
    const old = before.get(block.key)
    if (!old || old.kind !== block.kind || old.at !== block.at) return block
    if (block.kind === 'user') {
      const user = old as typeof block
      return user.text === block.text && user.files === block.files ? old : block
    }
    const agent = old as typeof block
    const kept = new Map(agent.items.map((item) => [item.key, item]))
    const items = block.items.map((item) => {
      const was = kept.get(item.key)
      return was && sameItem(was, item) ? was : item
    })
    const same = agent.endedAt === block.endedAt && agent.usage === block.usage && agent.items.length === items.length && items.every((item, index) => item === agent.items[index])
    return same ? old : { ...block, items }
  })
}

/** The request still waiting on an answer, if any. */
export function pendingRequest(records: readonly AgentEventRecord[]): RequestEvent | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const event = records[i]!.event
    if (event.type === 'request' && event.resolution === undefined) return event
  }
  return null
}

/** What the agent is doing right now, for the "working" line: the latest unfinished tool call. */
export function currentActivity(records: readonly AgentEventRecord[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const event = records[i]!.event
    if (event.type === 'user_message') return null
    if (event.type === 'tool' && event.tool.status !== 'completed' && event.tool.status !== 'failed') return event.tool.title || null
  }
  return null
}

export function lastPromptAt(records: readonly AgentEventRecord[]): number | null {
  for (let i = records.length - 1; i >= 0; i--) if (records[i]!.event.type === 'user_message') return records[i]!.at
  return null
}

const VERBS: Record<string, string> = {
  read: 'read', edit: 'edit', delete: 'delete', move: 'move', search: 'search', execute: 'bash', think: 'think', fetch: 'fetch', switch_mode: 'mode', other: 'tool',
}

export const toolVerb = (tool: GlanceTool): string => tool.verb ?? VERBS[tool.kind ?? 'other'] ?? 'tool'

/** The row's middle column: a path or command when there is one, otherwise the title. */
export function toolSubject(tool: GlanceTool, root?: string): string {
  if (tool.subject) return tool.subject
  if (tool.path) return root && tool.path.startsWith(`${root}/`) ? tool.path.slice(root.length + 1) : tool.path
  return tool.title || '…'
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
