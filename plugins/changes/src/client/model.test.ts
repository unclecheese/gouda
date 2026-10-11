import { expect, test } from 'vitest'
import { diffLines } from '@gouda/core/diff-lines.ts'
import type { ChangedFile } from '../contract/changes.ts'
import { expandGap, firstChangedLine, pickLines, refLabel, sections, splitPath, statusLetter, withGaps } from './model.ts'

const file = (path: string, staged: ChangedFile['staged'], unstaged: ChangedFile['unstaged']): ChangedFile => ({ path, staged, unstaged, additions: 0, deletions: 0 })

test('a file appears in each side it has changes on', () => {
  const files = [file('a', 'modified', null), file('b', null, 'untracked'), file('c', 'modified', 'modified')]
  expect(sections(files)).toEqual({
    staged: [{ file: files[0], status: 'modified' }, { file: files[2], status: 'modified' }],
    unstaged: [{ file: files[1], status: 'untracked' }, { file: files[2], status: 'modified' }],
  })
})

test('status letters', () => {
  expect(['modified', 'added', 'deleted', 'renamed', 'untracked', 'conflicted'].map((s) => statusLetter(s as never))).toEqual(['M', 'A', 'D', 'R', 'U', '!'])
})

test('paths split into directory and name', () => {
  expect(splitPath('src/a/b.ts')).toEqual({ dir: 'src/a/', name: 'b.ts' })
  expect(splitPath('b.ts')).toEqual({ dir: '', name: 'b.ts' })
})

test('gaps mark the lines a diff leaves out, and expand from the full text', () => {
  const patch = ['@@ -3,2 +3,2 @@', ' three', '-four', '+4', '@@ -9 +9,2 @@', ' nine', '+nine and a half'].join('\n')
  const rows = withGaps(diffLines(patch))
  expect(rows.filter((r) => r.kind === 'gap')).toEqual([
    { kind: 'gap', from: 1, to: 2, oldFrom: 1 },
    { kind: 'gap', from: 5, to: 8, oldFrom: 5 },
    { kind: 'gap', from: 11, to: null, oldFrom: 10 },
  ])
  const text = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
  expect(expandGap({ kind: 'gap', from: 5, to: 8, oldFrom: 5 }, text).map((l) => l.kind === 'context' && [l.old, l.new, l.text])).toEqual([
    [5, 5, 'line 5'], [6, 6, 'line 6'], [7, 7, 'line 7'], [8, 8, 'line 8'],
  ])
  expect(expandGap({ kind: 'gap', from: 11, to: null, oldFrom: 10 }, text).map((l) => l.kind === 'context' && l.old)).toEqual([10, 11])
  expect(withGaps(diffLines(''))).toEqual([])
})

test('the first changed line is the first added line, or where the first deletion was', () => {
  expect(firstChangedLine(diffLines(['@@ -3,3 +3,3 @@', ' three', '-four', '+4', ' five'].join('\n')))).toBe(4)
  expect(firstChangedLine(diffLines(['@@ -3,3 +3,2 @@', ' three', '-four', ' five', '@@ -9 +8,2 @@', '+eight'].join('\n')))).toBe(4)
  expect(firstChangedLine(diffLines(['@@ -1,2 +0,0 @@', '-one', '-two'].join('\n')))).toBe(1)
  expect(firstChangedLine(diffLines(''))).toBeUndefined()
})

test('refs read as branch, origin branch and tag names', () => {
  expect(refLabel('refs/heads/feature/x')).toEqual({ name: 'feature/x', kind: 'branch' })
  expect(refLabel('refs/remotes/origin/main')).toEqual({ name: 'origin/main', kind: 'remote' })
  expect(refLabel('refs/tags/v1.2')).toEqual({ name: 'v1.2', kind: 'tag' })
})

test('picking a line ticks or unticks it, and a range sets every added or removed line between to the same', () => {
  // Rows: 0 hunk, 1 context, 2 -two, 3 +2, 4 hunk, 5 context, 6 -nine, 7 +9.
  const rows = diffLines('@@ -1,2 +1,2 @@\n one\n-two\n+2\n@@ -8,2 +8,2 @@\n eight\n-nine\n+9\n')
  expect([...pickLines(rows, new Set(), 3, true)]).toEqual([3])
  expect([...pickLines(rows, new Set([3, 6]), 3, false)]).toEqual([6])
  expect([...pickLines(rows, new Set(), 7, true, 2)].sort()).toEqual([2, 3, 6, 7])
  expect([...pickLines(rows, new Set([2, 3, 6, 7]), 3, false, 7)]).toEqual([2])
})
