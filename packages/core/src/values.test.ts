import { expect, test } from 'vitest'
import { isTable, same } from './values.ts'

test('a table is an object that is neither null nor a list', () => {
  expect(isTable({ a: 1 })).toBe(true)
  expect(isTable(null)).toBe(false)
  expect(isTable([1])).toBe(false)
  expect(isTable('a')).toBe(false)
})

test('same compares deeply, ignoring key order and missing keys', () => {
  expect(same({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true)
  expect(same({ a: 1, b: undefined }, { a: 1 })).toBe(true)
  expect(same([1, 2], [2, 1])).toBe(false)
  expect(same({ a: 1 }, { a: '1' })).toBe(false)
  expect(same(null, {})).toBe(false)
})
