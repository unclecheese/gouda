import { expect, test } from 'vitest'
import { parseHunkHeader } from './diff-hunk.ts'

test('a hunk header gives both sides, with an omitted count meaning one line', () => {
  expect(parseHunkHeader('@@ -3,2 +4,0 @@ function heading')).toEqual({ oldStart: 3, oldLines: 2, newStart: 4, newLines: 0 })
  expect(parseHunkHeader('@@ -7 +9 @@')).toEqual({ oldStart: 7, oldLines: 1, newStart: 9, newLines: 1 })
})

test("a line that isn't a hunk header gives null", () => {
  expect(parseHunkHeader(' @@ -1 +1 @@')).toBeNull()
  expect(parseHunkHeader('+@@ -1 +1 @@')).toBeNull()
  expect(parseHunkHeader('@@ malformed @@')).toBeNull()
})
