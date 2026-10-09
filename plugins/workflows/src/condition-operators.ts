// Shared by the service, which checks and weighs `if` conditions, and the editor, which builds them.
import type { ConditionOperator } from './contract.ts'

/** Each operator, in the words the condition builder shows. */
export const CONDITION_OPERATOR_LABEL: Record<ConditionOperator, string> = {
  eq: 'equals',
  ne: 'doesn’t equal',
  lt: 'is less than',
  lte: 'is at most',
  gt: 'is more than',
  gte: 'is at least',
  contains: 'contains',
  in: 'is one of',
  missing: 'is missing',
  present: 'is present',
}

export const CONDITION_OPERATORS = Object.keys(CONDITION_OPERATOR_LABEL) as ConditionOperator[]

/** The operators that look at the left side alone, and so take no right side. */
export const PRESENCE_OPERATORS: ReadonlySet<ConditionOperator> = new Set(['missing', 'present'])

export const CONDITION_LIMITS = { depth: 4, comparisons: 32 }
