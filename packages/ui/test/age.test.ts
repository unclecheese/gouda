import { expect, test } from 'vitest'
import { relativeAge } from '../src/age.ts'

test('ages read as compact relative times', () => {
  const now = 10 * 86_400_000
  expect(relativeAge(now - 30_000, now)).toBe('now')
  expect(relativeAge(now - 5 * 60_000, now)).toBe('5m ago')
  expect(relativeAge(now - 3 * 3_600_000, now)).toBe('3h ago')
  expect(relativeAge(now - 2 * 86_400_000, now)).toBe('2d ago')
})
