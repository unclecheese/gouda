// The limits a budget can set, shared by the service that holds turns to them and the renderer that
// shows spend against them.
import type { Usage } from '@gouda/protocol/domain.ts'
import type { WorkflowBudget } from './contract.ts'

/** A limit: its field, its key in a workflow file, the usage it caps, and what it counts, which cost doesn't name. */
export type BudgetLimit = { key: keyof WorkflowBudget; file: string; measure: keyof Usage; noun?: string }

export const BUDGET_LIMITS: readonly BudgetLimit[] = [
  { key: 'maxCostUsd', file: 'max_cost_usd', measure: 'costUsd' },
  { key: 'maxTurns', file: 'max_turns', measure: 'turns', noun: 'turn' },
  { key: 'maxInputTokens', file: 'max_input_tokens', measure: 'inputTokens', noun: 'input token' },
  { key: 'maxOutputTokens', file: 'max_output_tokens', measure: 'outputTokens', noun: 'output token' },
]
