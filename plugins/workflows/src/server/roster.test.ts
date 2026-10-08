import { describe, expect, test } from 'vitest'
import type { WorkflowDef, WorkflowStepDef } from '../contract.ts'
import { buildRoster, MAX_TITLE_CHARS, titleProblems } from './roster.ts'

const child: WorkflowDef = {
  formatVersion: 1,
  name: 'Fix',
  steps: [],
  inputs: [{ name: 'test', required: true }, { name: 'attempts', schema: { type: 'number' }, default: 1 }],
}

const step = (extra: Partial<WorkflowStepDef> = {}): WorkflowStepDef => ({
  id: 'each', name: 'Each', kind: 'for-each', workflow: 'fix', items: { step: 'plan', pointer: '/tests' }, itemKey: '/id',
  with: { test: { item: '/name' } }, ...extra,
})

const plan = (tests: unknown) => ({ inputs: { branch: 'main' }, steps: { plan: { tests } as never } })

describe('buildRoster', () => {
  test('gives each item its key, a default title of the workflow and key, and its inputs with the child’s defaults', () => {
    const roster = buildRoster(step(), child, plan([{ id: 'a1', name: 'parses' }, { id: 7, name: 'renders' }]))
    expect(roster).toEqual([
      { key: 'a1', title: 'Fix: a1', inputs: { test: 'parses', attempts: 1 } },
      { key: '7', title: 'Fix: 7', inputs: { test: 'renders', attempts: 1 } },
    ])
  })

  test('titles each child from its template, reading the item, the inputs and earlier steps', () => {
    const def = step({
      title: 'Fix ${test}  on\n${branch}',
      titleWith: { test: { item: '/name' }, branch: { input: 'branch' } },
    })
    expect(buildRoster(def, child, plan([{ id: 'a', name: 'parses' }])).map((entry) => entry.title)).toEqual(['Fix parses on main'])
    const long = buildRoster(step({ title: '${n}', titleWith: { n: { item: '/name' } } }), child, plan([{ id: 'a', name: 'x'.repeat(500) }]))
    expect(long[0]!.title).toHaveLength(MAX_TITLE_CHARS)
  })

  test('an empty title falls back to the default, and an item key of the item itself reads a list of strings', () => {
    const roster = buildRoster(step({ itemKey: '', title: '${n}', titleWith: { n: { item: '/missing', fallback: '' } }, with: { test: { item: '' } } }), child, plan(['parses', 'renders']))
    expect(roster).toEqual([
      { key: 'parses', title: 'Fix: parses', inputs: { test: 'parses', attempts: 1 } },
      { key: 'renders', title: 'Fix: renders', inputs: { test: 'renders', attempts: 1 } },
    ])
  })

  test('an empty list is an empty roster', () => {
    expect(buildRoster(step(), child, plan([]))).toEqual([])
  })

  test('refuses a list that is missing or not a list', () => {
    expect(() => buildRoster(step(), child, { steps: {} })).toThrow('There is no list to run over.')
    expect(() => buildRoster(step(), child, plan({ id: 'a' }))).toThrow('The list to run over is not a list.')
  })

  test('names every item with a missing, empty, unusable or repeated key, and every item whose inputs or title can’t be read', () => {
    const def = step({ title: '${n}', titleWith: { n: { item: '/label' } } })
    const items = [
      { id: 'a', name: 'one', label: 'A' },
      { name: 'two', label: 'B' },
      { id: ' ', name: 'three', label: 'C' },
      { id: { deep: true }, name: 'four', label: 'D' },
      { id: 'a', name: 'five', label: 'E' },
      { id: 'b', name: 6, label: 'F' },
      { id: 'c', name: 'seven' },
    ]
    expect(() => buildRoster(def, child, plan(items))).toThrow([
      "The list can't be run: item 2 has no key: '/id' isn't a string or number with something in it",
      "item 3 has no key: '/id' isn't a string or number with something in it",
      "item 4 has no key: '/id' isn't a string or number with something in it",
      "item 5 has the same key as item 1: 'a'",
      "item 'b': input 'test' must be a string",
      "item 'c': its title's 'n' is missing.",
    ].join('; '))
  })
})

describe('titleProblems', () => {
  test('refuses a token that isn’t a name, or one no binding gives', () => {
    expect(titleProblems("step 'Each'", 'Fix ${test} on ${inputs.branch} by ${who}', new Set(['test']))).toEqual([
      "step 'Each' title has invalid token '${inputs.branch}'",
      "step 'Each' title reads 'who', which title_with doesn't bind",
    ])
    expect(titleProblems("step 'Each'", undefined, new Set())).toEqual([])
  })
})
