import { expect, test } from 'vitest'
import { allocateColour, PROJECT_PALETTE } from './colour.ts'

test('takes the first unused colour', () => {
  expect(allocateColour([])).toBe(PROJECT_PALETTE[0])
  expect(allocateColour([PROJECT_PALETTE[0]!.toUpperCase()])).toBe(PROJECT_PALETTE[1])
})

test('falls back deterministically once the palette is exhausted', () => {
  expect(allocateColour(PROJECT_PALETTE)).toBe(PROJECT_PALETTE[0])
  expect(allocateColour(PROJECT_PALETTE)).toBe(allocateColour(PROJECT_PALETTE))
})
