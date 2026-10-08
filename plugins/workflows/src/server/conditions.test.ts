import { describe, expect, test } from 'vitest'
import type { ConditionOperator, JsonValue, WorkflowCondition } from '../contract.ts'
import { MISSING, type BindingRead } from './bindings.ts'
import { compareValues, conditionProblems, evaluateCondition } from './conditions.ts'

describe('compareValues', () => {
  const cases: [string, BindingRead, ConditionOperator, BindingRead, boolean][] = [
    ['equal numbers', 1, 'eq', 1, true],
    ['a number and its text', 1, 'eq', '1', false],
    ['false and 0', false, 'eq', 0, false],
    ['null and null', null, 'eq', null, true],
    ['null and an empty string', null, 'eq', '', false],
    ['different strings', 'a', 'ne', 'b', true],
    ['a number and its text, not equal', 1, 'ne', '1', true],
    ['less than', 1, 'lt', 2, true],
    ['at most, equal', 2, 'lte', 2, true],
    ['greater than', 3, 'gt', 2, true],
    ['at least, below', 1, 'gte', 2, false],
    ['strings in code point order', 'B', 'lt', 'a', true],
    ['a string containing another', 'tests failed', 'contains', 'fail', true],
    ['a list containing a value', ['a', 'b'], 'contains', 'b', true],
    ['a list not containing its text', [1, 2], 'contains', '1', false],
    ['a value in a list', 'b', 'in', ['a', 'b'], true],
    ['a number not in a list of its text', 1, 'in', ['1'], false],
    ['missing is missing', MISSING, 'missing', MISSING, true],
    ['null is not missing', null, 'missing', MISSING, false],
    ['null is present', null, 'present', MISSING, true],
    ['missing is not present', MISSING, 'present', MISSING, false],
  ]
  test.each(cases)('%s', (_, left, op, right, expected) => {
    expect(compareValues(left, op, right)).toBe(expected)
  })

  const refusals: [string, BindingRead, ConditionOperator, BindingRead, string][] = [
    ['a missing left side', MISSING, 'eq', 1, 'the left value is missing'],
    ['a missing right side', 1, 'ne', MISSING, 'the right value is missing'],
    ['a number against text', 1, 'lt', '2', 'needs two numbers or two strings'],
    ['booleans in order', true, 'gt', false, 'needs two numbers or two strings'],
    ['objects for equality', { a: 1 }, 'eq', { a: 1 }, 'needs a string, number, boolean or null on each side'],
    ['contains on a number', 12, 'contains', 1, 'needs two strings, or a list and a value'],
    ['in without a list', 'a', 'in', 'abc', 'needs a value and a list'],
  ]
  test.each(refusals)('refuses %s', (_, left, op, right, message) => {
    expect(() => compareValues(left, op, right)).toThrow(message)
  })
})

describe('evaluateCondition', () => {
  const values = { inputs: { branch: 'main' }, steps: { tests: { failed: 2, names: ['a', 'b'] } } }
  const failed = { step: 'tests', pointer: '/failed' }

  test('a comparison records both sides and whether it matched', () => {
    expect(evaluateCondition({ left: failed, op: 'gt', right: { literal: 0 } }, values)).toEqual({
      matched: true,
      checks: [{ op: 'gt', left: { from: 'tests/failed', value: 2 }, right: { from: null, value: 0 }, matched: true }],
    })
  })

  test('all needs every comparison and any needs one, and each stops at the first that settles it', () => {
    const passing = { left: { input: 'branch' }, op: 'eq', right: { literal: 'main' } } as const
    const failing = { left: failed, op: 'eq', right: { literal: 0 } } as const
    const all = evaluateCondition({ all: [passing, failing, passing] }, values)
    expect([all.matched, all.checks.map((check) => check.matched)]).toEqual([false, [true, false]])
    const any = evaluateCondition({ any: [failing, passing, failing] }, values)
    expect([any.matched, any.checks.map((check) => check.matched)]).toEqual([true, [false, true]])
  })

  test('a missing value fails unless the comparison tests for it, and a fallback stands in for it', () => {
    const absent = { step: 'tests', pointer: '/skipped' }
    expect(() => evaluateCondition({ left: absent, op: 'eq', right: { literal: 0 } }, values))
      .toThrow("Comparing tests/skipped with 0: the left value is missing. Test it with 'missing' or 'present', or give it a fallback.")
    expect(evaluateCondition({ left: absent, op: 'missing' }, values)).toEqual({
      matched: true, checks: [{ op: 'missing', left: { from: 'tests/skipped' }, matched: true }],
    })
    expect(evaluateCondition({ left: { ...absent, fallback: 0 }, op: 'eq', right: { literal: 0 } }, values).matched).toBe(true)
  })

  test('labels inputs and steps by where they read', () => {
    const checks = evaluateCondition({ all: [{ left: { input: 'branch' }, op: 'present' }, { left: { step: 'tests' }, op: 'present' }] }, values).checks
    expect(checks.map((check) => check.left.from)).toEqual(['inputs.branch', 'tests'])
  })
})

describe('conditionProblems', () => {
  const problems = (condition: unknown) => conditionProblems("step 'If'", condition, (label, binding) =>
    binding && typeof binding === 'object' && 'step' in binding && (binding as { step: unknown }).step === 'later' ? [`${label} references 'later'`] : [])
  const compare = (op: string, right?: JsonValue): WorkflowCondition =>
    ({ left: { literal: 1 }, op, ...(right === undefined ? {} : { right: { literal: right } }) }) as WorkflowCondition
  const nest = (depth: number): unknown => (depth ? { all: [nest(depth - 1)] } : compare('eq', 1))

  test('takes comparisons, all and any', () => {
    expect(problems(compare('eq', 1))).toEqual([])
    expect(problems({ any: [compare('present'), { all: [compare('lt', 2), compare('in', [1])] }] })).toEqual([])
  })

  test('refuses a condition that is not one of the three shapes', () => {
    expect(problems(undefined)).toEqual(["step 'If' needs a condition"])
    expect(problems('x == 1')).toEqual(["step 'If' condition must be a table with all, any, or left and op"])
    expect(problems({ all: [], any: [] })).toEqual(["step 'If' condition must be a table with all, any, or left and op"])
    expect(problems({ all: [] })).toEqual(["step 'If' condition all must list at least one condition"])
    expect(problems({ left: { literal: 1 }, op: 'like', right: { literal: 1 } })).toEqual([
      "step 'If' condition op must be one of eq, ne, lt, lte, gt, gte, contains, in, missing or present",
    ])
    expect(problems({ ...compare('eq', 1), extra: true })).toEqual(["step 'If' condition can't take 'extra'"])
  })

  test('needs a right side except for missing and present, which take none', () => {
    expect(problems(compare('eq'))).toEqual(["step 'If' condition 'eq' needs a right side"])
    expect(problems(compare('missing', 1))).toEqual(["step 'If' condition 'missing' takes no right side"])
  })

  test('checks each side as a binding, naming where it sits', () => {
    expect(problems({ any: [compare('present'), { left: { step: 'later' }, op: 'present' }] }))
      .toEqual(["step 'If' condition any[2] left references 'later'"])
  })

  test('bounds how deep groups nest and how many comparisons there are', () => {
    expect(problems(nest(4))).toEqual([])
    expect(problems(nest(5))).toEqual(["step 'If' condition nests groups more than 4 deep"])
    expect(problems({ all: Array.from({ length: 33 }, () => compare('eq', 1)) })).toEqual(["step 'If' condition has more than 32 comparisons"])
  })
})
