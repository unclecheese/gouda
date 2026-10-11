import { expect, test } from 'vitest'
import type { ChangedFile } from '../contract/changes.ts'
import { diffLines, expandGap, firstChangedLine, refLabel, sections, splitPath, statusLetter, withGaps } from './model.ts'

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

test('a unified diff becomes numbered lines, without the file header', () => {
  const diff = [
    'diff --git a/a.txt b/a.txt',
    'index 1..2 100644',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,3 +1,3 @@ heading',
    ' one',
    '-two',
    '+2',
    ' three',
    '\\ No newline at end of file',
    '',
  ].join('\n')
  expect(diffLines(diff)).toEqual([
    { kind: 'hunk', text: '@@ -1,3 +1,3 @@ heading' },
    { kind: 'context', old: 1, new: 1, text: 'one' },
    { kind: 'del', old: 2, text: 'two' },
    { kind: 'add', new: 2, text: '2' },
    { kind: 'context', old: 3, new: 3, text: 'three' },
  ])
})

test('a binary diff says so', () => {
  expect(diffLines('diff --git a/x b/x\nBinary files a/x and b/x differ\n')).toEqual([{ kind: 'note', text: 'Binary file' }])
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
