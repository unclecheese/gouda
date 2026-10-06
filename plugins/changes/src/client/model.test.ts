import { expect, test } from 'vitest'
import type { ChangedFile } from '../contract/changes.ts'
import { diffLines, sections, splitPath, statusLetter } from './model.ts'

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
