import type { AgentEvent, AgentToolCall } from './events.ts'

export type RequestEvent = Extract<AgentEvent, { type: 'request' }>

/** A tool call as Home shows it, without what went in or came out. */
export type GlanceTool = Pick<AgentToolCall, 'id' | 'title' | 'kind' | 'path' | 'verb' | 'subject'>

/** What Home shows of an open session, read from the end of its transcript. */
export type SessionGlance = {
  sessionId: string
  /** When anything last happened in it, or when it began. */
  activeAt: number
  /** When its latest prompt was sent, which began its current or last turn. */
  turnAt: number | null
  /** When that turn ended, once it has. */
  endedAt: number | null
  /** How many files that turn changed. */
  files: number
  /** The tool call running now. */
  tool: GlanceTool | null
  /** How far through its plan Claude is. */
  plan: { done: number; total: number } | null
  /** The question or permission its turn is waiting on, and when it was asked. */
  request: (RequestEvent & { at: number }) | null
  /** Why its last turn failed. */
  error: string | null
}

export const glanceTool = ({ id, title, kind, path, verb, subject }: AgentToolCall): GlanceTool => ({ id, title, kind, path, verb, subject })

export const planProgress = (entries: ReadonlyArray<{ status: string }>): SessionGlance['plan'] =>
  entries.length ? { done: entries.filter((entry) => entry.status === 'completed').length, total: entries.length } : null
