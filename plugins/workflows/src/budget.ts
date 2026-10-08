// The limits a budget can set, shared by the service that holds turns to them and the renderer that
// shows spend against them.
import type { Usage } from '@gouda/protocol/domain.ts'
import type { WorkflowBudget } from './contract.ts'

/** A limit: its field, its key in a workflow file, the usage it caps, and whether it counts whole things. */
export type BudgetLimit = { key: keyof WorkflowBudget; file: string; measure: keyof Usage; whole: boolean }

export const BUDGET_LIMITS: readonly BudgetLimit[] = [
  { key: 'maxCostUsd', file: 'max_cost_usd', measure: 'costUsd', whole: false },
  { key: 'maxTurns', file: 'max_turns', measure: 'turns', whole: true },
  { key: 'maxInputTokens', file: 'max_input_tokens', measure: 'inputTokens', whole: true },
  { key: 'maxOutputTokens', file: 'max_output_tokens', measure: 'outputTokens', whole: true },
]
