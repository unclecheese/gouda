// One Claude turn run on another plugin's behalf and awaited, the way a workflow step asks an agent.
import { roundCost, type SessionOrigin, type Usage } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord } from './events.ts'

/** Something the turn should read alongside its prompt, such as an earlier step's output. */
export type TurnMaterial = { label: string; content: string }

export type TurnRequest = {
  worktreeId: string
  prompt: string
  /**
   * The JSON schema of the result wanted. Claude is told to end with a fenced `json` block matching it,
   * and reminded up to twice when it doesn't.
   */
  schema?: object
  /** Sent after the prompt, each under its label. The worktree's selected Context block always follows. */
  context?: TurnMaterial[]
  /** Continues this session rather than starting one, as a retry or the next round of a loop does. */
  sessionId?: string
  /**
   * Holds Claude to looking: the built-in tools that read files and Gouda's tools that only read, and none
   * of the MCP servers in the user's own Claude settings. Absent means Claude's usual set, and all of Gouda's.
   */
  readOnly?: boolean
  /** A new session's title. Claude's own titles don't replace it. */
  title: string
  origin: SessionOrigin
  /** Aborting cancels the turn. */
  signal: AbortSignal
  /** Each transcript row the turn writes or rewrites, as it happens. */
  onEvent?(record: AgentEventRecord): void
  /**
   * What Claude reports the turn spent after it has ended, as each report arrives, until the session's next
   * turn starts: a cost update can land after the turn's response, or come later from a task the turn left running.
   */
  onLateUsage?(usage: Partial<Usage>): void
}

/**
 * How the turn ended. `ok` has a final message; `error` is a turn that failed or couldn't start;
 * `refused` is Claude declining; `malformed` is a turn that ended without the result it was asked for.
 */
export type TurnStatus = 'ok' | 'error' | 'malformed' | 'refused' | 'cancelled'

export type TurnResult = {
  status: TurnStatus
  /** Claude's final message in the turn, or empty when it said nothing. */
  text: string
  /** The value parsed from the final message when the request had a schema, otherwise null. */
  structured: unknown
  sessionId: string
  /** Why a turn that isn't `ok` ended the way it did. */
  error?: string
  /** What the turn spent, the reminders to carry on included, as one turn. */
  usage: Usage
}

export type ExecuteTurn = (request: TurnRequest) => Promise<TurnResult>

export const NO_USAGE: Usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }

export const addUsage = (a: Usage, b: Partial<Usage>): Usage => ({
  inputTokens: a.inputTokens + (b.inputTokens ?? 0),
  cacheReadTokens: a.cacheReadTokens + (b.cacheReadTokens ?? 0),
  outputTokens: a.outputTokens + (b.outputTokens ?? 0),
  costUsd: roundCost(a.costUsd + (b.costUsd ?? 0)),
  turns: a.turns + (b.turns ?? 0),
})
