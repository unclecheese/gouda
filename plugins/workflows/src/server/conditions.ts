// `if` conditions: comparisons over bindings, grouped by all and any. Pure, so the validator and the
// handler agree on what a condition means.
import { messageOf } from '@gouda/ui/errors.ts'
import type { ConditionCheck, ConditionOperand, ConditionOperator, JsonValue, WorkflowBinding, WorkflowCondition } from '../contract.ts'
import { MISSING, readBinding, type BindingContext, type BindingRead } from './bindings.ts'

export const CONDITION_OPERATORS: readonly ConditionOperator[] = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'in', 'missing', 'present']
export const CONDITION_LIMITS = { depth: 4, comparisons: 32 }

const PRESENCE = new Set<ConditionOperator>(['missing', 'present'])

type Primitive = string | number | boolean | null
const primitive = (value: JsonValue): value is Primitive => value === null || typeof value !== 'object'

/**
 * Whether `left op right` holds. Never coerces: 1 is not '1' and false is not 0. Throws on a missing
 * side, unless the operator tests for one, and on values the operator can't weigh.
 */
export function compareValues(left: BindingRead, op: ConditionOperator, right: BindingRead = MISSING): boolean {
  if (op === 'missing') return left === MISSING
  if (op === 'present') return left !== MISSING
  if (left === MISSING) throw new Error('the left value is missing')
  if (right === MISSING) throw new Error('the right value is missing')
  if (op === 'in') {
    if (!primitive(left) || !Array.isArray(right) || !right.every(primitive)) throw new Error("'in' needs a value and a list")
    return right.some((item) => item === left)
  }
  if (op === 'contains') {
    if (typeof left === 'string' && typeof right === 'string') return left.includes(right)
    if (Array.isArray(left) && left.every(primitive) && primitive(right)) return left.some((item) => item === right)
    throw new Error("'contains' needs two strings, or a list and a value")
  }
  if (!primitive(left) || !primitive(right)) throw new Error(`'${op}' needs a string, number, boolean or null on each side`)
  if (op === 'eq') return left === right
  if (op === 'ne') return left !== right
  if (!((typeof left === 'number' && typeof right === 'number') || (typeof left === 'string' && typeof right === 'string'))) {
    throw new Error(`'${op}' needs two numbers or two strings`)
  }
  if (op === 'lt') return left < right
  if (op === 'lte') return left <= right
  if (op === 'gt') return left > right
  return left >= right
}

/** Where a binding reads, as a person would name it: `tests/failed`, `inputs.branch`, or null for a literal. */
function bindingFrom(binding: WorkflowBinding): string | null {
  if ('literal' in binding) return null
  if ('input' in binding) return `inputs.${binding.input}${binding.pointer ?? ''}`
  if ('step' in binding) return `${binding.step}${binding.pointer ?? ''}`
  return 'item' in binding ? `item${binding.item}` : `event${binding.event}`
}

const operandText = (binding: WorkflowBinding): string => bindingFrom(binding) ?? JSON.stringify((binding as { literal: JsonValue }).literal)

/** Whether the condition holds, and the comparisons it took to know. Throws naming the comparison that couldn't be made. */
export function evaluateCondition(condition: WorkflowCondition, context: BindingContext): { matched: boolean; checks: ConditionCheck[] } {
  const checks: ConditionCheck[] = []
  const operand = (binding: WorkflowBinding, value: BindingRead): ConditionOperand =>
    ({ from: bindingFrom(binding), ...(value === MISSING ? {} : { value }) })
  const visit = (node: WorkflowCondition): boolean => {
    if ('all' in node) return node.all.every(visit)
    if ('any' in node) return node.any.some(visit)
    const { left, op, right } = node
    try {
      const leftValue = readBinding(left, context)
      const rightValue = right ? readBinding(right, context) : MISSING
      const matched = compareValues(leftValue, op, rightValue)
      checks.push({ op, left: operand(left, leftValue), ...(right ? { right: operand(right, rightValue) } : {}), matched })
      return matched
    } catch (error) {
      const reason = messageOf(error)
      const hint = reason.endsWith('is missing') ? ". Test it with 'missing' or 'present', or give it a fallback" : ''
      throw new Error(`Comparing ${operandText(left)}${right ? ` with ${operandText(right)}` : ''}: ${reason}${hint}.`)
    }
  }
  return { matched: visit(condition), checks }
}

const isTable = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * What is wrong with a condition as a definition holds it. `binding` checks each side, given the label
 * to report it under.
 */
export function conditionProblems(label: string, value: unknown, binding: (label: string, value: unknown) => string[]): string[] {
  if (value === undefined) return [`${label} needs a condition`]
  const errors: string[] = []
  let comparisons = 0
  let tooDeep = false
  const visit = (node: unknown, where: string, depth: number): void => {
    const shape = `${label} ${where} must be a table with all, any, or left and op`
    if (!isTable(node)) return void errors.push(shape)
    const groups = (['all', 'any'] as const).filter((key) => Object.hasOwn(node, key))
    const comparison = Object.hasOwn(node, 'left') || Object.hasOwn(node, 'op')
    if (groups.length + (comparison ? 1 : 0) !== 1) return void errors.push(shape)
    if (groups.length) {
      const key = groups[0]!
      if (Object.keys(node).length > 1) return void errors.push(`${label} ${where} can't take anything beside '${key}'`)
      const children = node[key]
      if (!Array.isArray(children) || !children.length) return void errors.push(`${label} ${where} ${key} must list at least one condition`)
      if (depth >= CONDITION_LIMITS.depth) {
        tooDeep = true
        return
      }
      children.forEach((child, index) => visit(child, `${where} ${key}[${index + 1}]`, depth + 1))
      return
    }
    comparisons += 1
    for (const key of Object.keys(node)) if (!['left', 'op', 'right'].includes(key)) errors.push(`${label} ${where} can't take '${key}'`)
    const op = node.op as ConditionOperator
    if (!CONDITION_OPERATORS.includes(op)) {
      errors.push(`${label} ${where} op must be one of ${CONDITION_OPERATORS.slice(0, -1).join(', ')} or ${CONDITION_OPERATORS.at(-1)}`)
    } else if (PRESENCE.has(op) && node.right !== undefined) errors.push(`${label} ${where} '${op}' takes no right side`)
    else if (!PRESENCE.has(op) && node.right === undefined) errors.push(`${label} ${where} '${op}' needs a right side`)
    errors.push(...binding(`${label} ${where} left`, node.left))
    if (node.right !== undefined) errors.push(...binding(`${label} ${where} right`, node.right))
  }
  visit(value, 'condition', 0)
  if (tooDeep) errors.push(`${label} condition nests groups more than ${CONDITION_LIMITS.depth} deep`)
  if (comparisons > CONDITION_LIMITS.comparisons) errors.push(`${label} condition has more than ${CONDITION_LIMITS.comparisons} comparisons`)
  return errors
}
