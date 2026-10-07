// One Claude turn run on another plugin's behalf and awaited, the way a workflow step asks an agent.
import type { SessionOrigin } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord } from './events.ts'

export type TurnRequest = {
  worktreeId: string
  prompt: string
  /** Continues this session rather than starting one, as a retry or the next round of a loop does. */
  sessionId?: string
  /** A new session's title. Claude's own titles don't replace it. */
  title: string
  origin: SessionOrigin
  /** Aborting cancels the turn. */
  signal: AbortSignal
  /** Each transcript row the turn writes or rewrites, as it happens. */
  onEvent?(record: AgentEventRecord): void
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
  structured: unknown
  sessionId: string
  /** Why a turn that isn't `ok` ended the way it did. */
  error?: string
}

export type ExecuteTurn = (request: TurnRequest) => Promise<TurnResult>
