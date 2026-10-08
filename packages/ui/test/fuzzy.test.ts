import { expect, test } from 'vitest'
import { fuzzyScore, rankBy } from '../src/fuzzy.ts'

test.each([
  ['app', 'src/app.ts', 2 + 3 + 3],
  ['App', 'src/client/App.tsx', 2 + 3 + 3],
  ['clapp', 'src/client/App.tsx', 1 + 1 + 2 + 3 + 3],
  ['nw', 'New worktree…', 2 + 1],
  ['ow', 'Open workflows', 2 + 2],
  ['', 'anything', 0],
])('%j scores %j as %i', (query, text, score) => {
  expect(fuzzyScore(query, text)).toBe(score)
})

test('a query whose characters are not all there, in order, does not match', () => {
  expect(fuzzyScore('zzz', 'src/app.ts')).toBeNull()
  expect(fuzzyScore('ppa', 'app')).toBeNull()
})

test('rankBy keeps the matches, best first by their best text, ties in their order', () => {
  const items = [
    { id: 'a', texts: ['a/p/p'] },
    { id: 'b', texts: ['zzz'] },
    { id: 'c', texts: ['lib/xpp', 'app'] },
    { id: 'd', texts: ['src/app.ts'] },
  ]
  expect(rankBy(items, (item) => item.texts, 'app').map((item) => item.id)).toEqual(['c', 'd', 'a'])
  expect(rankBy(['b.ts', 'a.ts'], (path) => path, '')).toEqual(['b.ts', 'a.ts'])
})
