import { expect, test } from 'vitest'
import type { WorkflowDef, WorkflowStepDef } from '../../contract.ts'
import { unreachableSteps } from './graph.ts'

const def = (steps: WorkflowStepDef[]): WorkflowDef => ({ formatVersion: 1, name: 'Graph', steps })
const step = (id: string, after?: string[]): WorkflowStepDef => ({ id, name: id, ...(after ? { after } : {}) })

test('a blocked step takes everything only it leads to', () => {
  const graph = def([step('a'), step('b'), step('c'), step('d', [])])
  expect([...unreachableSteps(graph, new Set(['b']))]).toEqual(['c'])
})

test('a join stays reachable while one of its predecessors is alive', () => {
  const graph = def([step('a', []), step('b', []), step('join', ['a', 'b'])])
  expect([...unreachableSteps(graph, new Set(['a']))]).toEqual([])
  expect([...unreachableSteps(graph, new Set(['a', 'b']))]).toEqual(['join'])
})

test('a chosen branch target counts as a root', () => {
  const graph = def([step('decide'), step('yes', ['decide']), step('no', ['decide']), step('after', ['yes'])])
  expect([...unreachableSteps(graph, new Set(['decide', 'no']), new Set(['yes']))]).toEqual([])
})
