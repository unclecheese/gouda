import { describe, expect, test } from 'vitest'
import type { BindingSource, WorkflowBinding } from '../contract.ts'
import { bindingProblems, MISSING, parsePointer, readBinding, readPointer, type BindingScope } from './bindings.ts'

const context = {
  inputs: { issue: 'GOU-1', limits: { retries: 3 } },
  steps: { plan: { files: ['a.ts', 'b/c.ts'], 'a/b': 1, 'm~n': 2, count: 0, empty: null } },
  item: { key: 'k1', tags: ['x'] },
  event: { pr: { number: 42, headSha: 'abc' } },
}

describe('parsePointer', () => {
  test('reads RFC 6901, with ~1 and ~0 escapes, and an empty pointer as the whole value', () => {
    expect(parsePointer('')).toEqual([])
    expect(parsePointer('/files/0')).toEqual(['files', '0'])
    expect(parsePointer('/a~1b/m~0n')).toEqual(['a/b', 'm~n'])
    expect(parsePointer('/')).toEqual([''])
  })

  test('refuses a pointer without a leading slash, a bad escape and prototype keys', () => {
    for (const pointer of ['files', '/a~2', '/a~', '/__proto__', '/x/constructor', '/prototype', 7]) {
      expect(parsePointer(pointer)).toBeNull()
    }
  })
})

describe('readPointer', () => {
  test('walks objects and arrays by own keys only', () => {
    expect(readPointer(context.steps.plan, '/files/1')).toBe('b/c.ts')
    expect(readPointer(context.steps.plan, '/a~1b')).toBe(1)
    expect(readPointer(context.steps.plan, '/m~0n')).toBe(2)
    expect(readPointer(context.steps.plan, '/empty')).toBeNull()
  })

  test('is missing past the end, through a primitive, at a non-index array key and at an inherited key', () => {
    expect(readPointer(context.steps.plan, '/files/2')).toBe(MISSING)
    expect(readPointer(context.steps.plan, '/count/x')).toBe(MISSING)
    expect(readPointer(context.steps.plan, '/files/length')).toBe(MISSING)
    expect(readPointer(context.steps.plan, '/files/01')).toBe(MISSING)
    expect(readPointer(context.steps.plan, '/toString')).toBe(MISSING)
  })

  test('throws on a pointer that is not safe', () => {
    expect(() => readPointer(context.steps.plan, '/__proto__')).toThrow("'/__proto__' is not a valid JSON pointer")
  })
})

describe('readBinding', () => {
  const read = (binding: WorkflowBinding) => readBinding(binding, context)

  test('reads a literal, an input, a step value, the item and the event', () => {
    expect(read({ literal: { a: [1] } })).toEqual({ a: [1] })
    expect(read({ input: 'issue' })).toBe('GOU-1')
    expect(read({ input: 'limits', pointer: '/retries' })).toBe(3)
    expect(read({ step: 'plan', pointer: '/files/0' })).toBe('a.ts')
    expect(read({ step: 'plan', pointer: '/count' })).toBe(0)
    expect(read({ item: '/key' })).toBe('k1')
    expect(read({ event: '/pr/number' })).toBe(42)
  })

  test('a value that isn’t there is missing, unless the binding has a fallback', () => {
    expect(read({ input: 'nope' })).toBe(MISSING)
    expect(read({ step: 'later' })).toBe(MISSING)
    expect(read({ step: 'plan', pointer: '/nope' })).toBe(MISSING)
    expect(readBinding({ item: '/key' }, {})).toBe(MISSING)
    expect(read({ step: 'plan', pointer: '/nope', fallback: 'none' })).toBe('none')
    expect(read({ step: 'plan', pointer: '/empty', fallback: 'none' })).toBeNull()
  })

  test('reads as text or as JSON text, and refuses to read a structure as text', () => {
    expect(read({ event: '/pr/number', as: 'text' })).toBe('42')
    expect(read({ literal: null, as: 'text' })).toBe('null')
    expect(read({ step: 'plan', pointer: '/files', as: 'json-text' })).toBe('["a.ts","b/c.ts"]')
    expect(read({ input: 'nope', fallback: false, as: 'text' })).toBe('false')
    expect(read({ input: 'nope', as: 'text' })).toBe(MISSING)
    expect(() => read({ step: 'plan', pointer: '/files', as: 'text' })).toThrow('only a string, number, boolean or null can be read as text')
  })

  test('never reads an inherited key as an input or step', () => {
    expect(read({ input: 'toString' })).toBe(MISSING)
    expect(read({ step: 'hasOwnProperty' })).toBe(MISSING)
  })
})

describe('bindingProblems', () => {
  const scope = (sources?: readonly BindingSource[]): BindingScope => ({
    inputs: new Set(['issue']),
    steps: new Map([['plan', true], ['notes', false], ['later', true]]),
    precedes: (id) => id !== 'later',
    sources,
  })
  const problems = (binding: unknown, sources?: readonly BindingSource[]) => bindingProblems("step 'Use' value", binding, scope(sources))

  test('accepts each source with its own fields, a fallback and a conversion', () => {
    for (const binding of [
      { literal: [1, { a: null }] },
      { input: 'issue', pointer: '' },
      { step: 'plan', pointer: '/files/0', fallback: 'none', as: 'text' },
      { step: 'plan', as: 'json-text' },
    ]) expect(problems(binding)).toEqual([])
    expect(problems({ item: '/key' }, ['item'])).toEqual([])
    expect(problems({ event: '/pr/number' }, ['event', 'literal'])).toEqual([])
  })

  test('refuses anything but exactly one source, and fields the source doesn’t take', () => {
    expect(problems('plan')).toEqual(["step 'Use' value must be a binding table, such as { step = \"id\", pointer = \"/field\" }"])
    expect(problems({ pointer: '/a' })).toEqual(["step 'Use' value must read exactly one of literal, input or step"])
    expect(problems({ input: 'issue', step: 'plan' })).toEqual(["step 'Use' value must read exactly one of literal, input or step"])
    expect(problems({ literal: 1, pointer: '/a' })).toEqual(["step 'Use' value can't take 'pointer'"])
    expect(problems({ step: 'plan', default: 1 })).toEqual(["step 'Use' value can't take 'default'"])
  })

  test('refuses a source this place can’t read', () => {
    expect(problems({ item: '/key' })).toEqual(["step 'Use' value can't read an item here"])
    expect(problems({ event: '/pr' })).toEqual(["step 'Use' value can't read an event here"])
    expect(problems({ input: 'issue' }, ['step'])).toEqual(["step 'Use' value can't read an input here"])
  })

  test('refuses an unsafe pointer, a bad conversion and a value JSON can’t hold', () => {
    expect(problems({ step: 'plan', pointer: '/__proto__/x' })).toEqual(["step 'Use' value pointer '/__proto__/x' is not a valid JSON pointer"])
    expect(problems({ item: 'key' }, ['item'])).toEqual(["step 'Use' value pointer 'key' is not a valid JSON pointer"])
    expect(problems({ step: 'plan', as: 'yaml' })).toEqual(["step 'Use' value as must be 'text' or 'json-text'"])
    expect(problems({ literal: new Date(0) })).toEqual(["step 'Use' value literal must be a JSON value"])
    expect(problems({ step: 'plan', fallback: [1, new Date(0)] })).toEqual(["step 'Use' value fallback must be a JSON value"])
    expect(problems({ input: 3 })).toEqual(["step 'Use' value input must be a name"])
  })

  test('an input must be declared, and a step must be a predecessor with structured output', () => {
    expect(problems({ input: 'pr' })).toEqual(["step 'Use' value references undeclared input 'pr'"])
    expect(problems({ step: 'nope' })).toEqual(["step 'Use' value references unknown step 'nope'"])
    expect(problems({ step: 'later' })).toEqual(["step 'Use' value references 'later', which is not one of its predecessors"])
    expect(problems({ step: 'notes' })).toEqual(["step 'Use' value references 'notes', which has no structured output"])
  })
})
