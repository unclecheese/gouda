import type { SessionState } from '@gouda/protocol/domain.ts'

// Ported from agent-thing's mergeAgentStates: the most urgent state across a worktree's sessions.
const PRIORITY: SessionState[] = ['needs_input', 'error', 'running', 'idle']

export function mergeStates(states: Iterable<SessionState>): SessionState {
  let best = PRIORITY.length - 1
  for (const state of states) best = Math.min(best, PRIORITY.indexOf(state))
  return PRIORITY[best]!
}
