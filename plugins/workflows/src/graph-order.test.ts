import { expect, test } from 'vitest'
import type { WorkflowDef, WorkflowStep, WorkflowStepDef } from './contract.ts'
import { graphOrder, orderSteps } from './graph-order.ts'

const def = (steps: (Omit<WorkflowStepDef, 'name' | 'kind'> & { kind?: string })[]): WorkflowDef => ({ formatVersion: 1, name: 'Graph', steps: steps.map((step) => ({ name: step.id, kind: 'agent', ...step })) })

const investigate = def([
  { id: 'reproduce', after: [] },
  { id: 'recent-changes', after: [] },
  { id: 'history', after: ['recent-changes'] },
  { id: 'synthesise', after: ['reproduce', 'history'] },
])

test('a chain sits under the step that starts it, and a join indents once', () => {
  expect(graphOrder(investigate).map((row) => [row.id, row.depth])).toEqual([
    ['reproduce', 0],
    ['recent-changes', 0],
    ['history', 0],
    ['synthesise', 1],
  ])
})

test('a join knows the steps it waits on', () => {
  expect(graphOrder(investigate).find((row) => row.id === 'synthesise')?.parents).toEqual(['reproduce', 'history'])
})

test('a branch target indents under the step that chooses it', () => {
  const branching = def([{ id: 'check', kind: 'decide', branches: { yes: 'yes' } }, { id: 'yes', after: ['check'] }, { id: 'then', after: ['yes'] }])
  expect(graphOrder(branching).map((row) => [row.id, row.depth])).toEqual([['check', 0], ['yes', 1], ['then', 1]])
})

test('a step declared before its predecessor still draws after it', () => {
  expect(graphOrder(def([{ id: 'late', after: ['early'] }, { id: 'early', after: [] }])).map((row) => row.id)).toEqual(['early', 'late'])
})

test('every step still draws when the graph has a cycle', () => {
  expect(graphOrder(def([{ id: 'a', after: ['b'] }, { id: 'b', after: ['a'] }])).map((row) => row.id)).toEqual(['a', 'b'])
})

test('a run’s steps follow the graph, and a step the definition lacks goes last', () => {
  const row = (stepId: string, idx: number) => ({ stepId, idx }) as WorkflowStep
  const ordered = orderSteps(investigate, [row('synthesise', 3), row('history', 2), row('stray', 4), row('reproduce', 0), row('recent-changes', 1)])
  expect(ordered.map((entry) => [entry.step.stepId, entry.depth])).toEqual([
    ['reproduce', 0], ['recent-changes', 0], ['history', 0], ['synthesise', 1], ['stray', 0],
  ])
})
