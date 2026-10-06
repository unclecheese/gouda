import { expect, test } from 'vitest'
import { mergeStates } from './agent-state.ts'

test('needs input beats every other state', () => {
  expect(mergeStates(['running', 'needs_input', 'error', 'idle'])).toBe('needs_input')
})

test('error beats running', () => {
  expect(mergeStates(['running', 'error'])).toBe('error')
})

test('running beats idle', () => {
  expect(mergeStates(['idle', 'running'])).toBe('running')
})

test('no sessions reads as idle', () => {
  expect(mergeStates([])).toBe('idle')
})
