import { expect, test } from 'vitest'
import { buildPatch, diffLines } from './diff-lines.ts'

const text = (...lines: string[]) => lines.join('\n') + '\n'

const header = ['diff --git a/f b/f', 'index 1111111..2222222 100644', '--- a/f', '+++ b/f']

// Rows: 0 hunk, 1-6 the first hunk (2 is -l2, 3 is +two), 7 hunk, 8-16 the second (11 is -l15, 12 +fifteen, 13 +extra).
const twoHunks = text(
  ...header,
  '@@ -1,5 +1,5 @@',
  ' l1',
  '-l2',
  '+two',
  ' l3',
  ' l4',
  ' l5',
  '@@ -12,7 +12,8 @@ function context',
  ' l12',
  ' l13',
  ' l14',
  '-l15',
  '+fifteen',
  '+extra',
  ' l16',
  ' l17',
  ' l18',
)

test('a unified diff becomes numbered lines, without the file header', () => {
  const diff = text(...header, '@@ -1,3 +1,3 @@ heading', ' one', '-two', '+2', ' three')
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

test('a missing final newline marks the line it follows', () => {
  const diff = text(...header, '@@ -1,2 +1,3 @@', ' a', '-b', '\\ No newline at end of file', '+b', '+c', '\\ No newline at end of file')
  expect(diffLines(diff)).toEqual([
    { kind: 'hunk', text: '@@ -1,2 +1,3 @@' },
    { kind: 'context', old: 1, new: 1, text: 'a' },
    { kind: 'del', old: 2, text: 'b', eof: true },
    { kind: 'add', new: 2, text: 'b' },
    { kind: 'add', new: 3, text: 'c', eof: true },
  ])
})

test('staging some lines drops the other additions and keeps the other deletions as context', () => {
  expect(buildPatch(twoHunks, [13], 'stage')).toEqual({
    patch: text(...header, '@@ -12,7 +12,8 @@ function context', ' l12', ' l13', ' l14', ' l15', '+extra', ' l16', ' l17', ' l18'),
  })
})

test('a staged hunk that changes the line count moves the next hunk’s new side', () => {
  expect(buildPatch(twoHunks, [3, 11], 'stage')).toEqual({
    patch: text(
      ...header,
      '@@ -1,5 +1,6 @@',
      ' l1',
      ' l2',
      '+two',
      ' l3',
      ' l4',
      ' l5',
      '@@ -12,7 +13,6 @@ function context',
      ' l12',
      ' l13',
      ' l14',
      '-l15',
      ' l16',
      ' l17',
      ' l18',
    ),
  })
})

test('unstaging or discarding some lines keeps the other additions as context and drops the other deletions', () => {
  const expected = text(...header, '@@ -12,7 +12,8 @@ function context', ' l12', ' l13', ' l14', '+fifteen', ' extra', ' l16', ' l17', ' l18')
  expect(buildPatch(twoHunks, [12], 'unstage')).toEqual({ patch: expected })
  expect(buildPatch(twoHunks, [12], 'discard')).toEqual({ patch: expected })
})

test('a reversed hunk that changes the line count moves the next hunk’s old side', () => {
  expect(buildPatch(twoHunks, [2, 12], 'discard')).toEqual({
    patch: text(
      ...header,
      '@@ -1,6 +1,5 @@',
      ' l1',
      '-l2',
      ' two',
      ' l3',
      ' l4',
      ' l5',
      '@@ -13,7 +12,8 @@ function context',
      ' l12',
      ' l13',
      ' l14',
      '+fifteen',
      ' extra',
      ' l16',
      ' l17',
      ' l18',
    ),
  })
})

test('a hunk beside a missing final newline goes whole or not at all, keeping its markers', () => {
  const diff = text(...header, '@@ -1,2 +1,3 @@', ' a', '-b', '\\ No newline at end of file', '+b', '+c', '\\ No newline at end of file')
  expect(buildPatch(diff, [4], 'stage')).toEqual({ refused: 'whole_hunk_only' })
  expect(buildPatch(diff, [2, 3], 'unstage')).toEqual({ refused: 'whole_hunk_only' })
  expect(buildPatch(diff, [2, 3, 4], 'stage')).toEqual({ patch: diff })
})

test('line bytes are kept exactly, carriage returns included', () => {
  const diff = text(...header, '@@ -1,2 +1,3 @@', ' keep\r', '-old\r', '+new\r', '+more\r')
  expect(buildPatch(diff, [3], 'stage')).toEqual({ patch: text(...header, '@@ -1,2 +1,3 @@', ' keep\r', ' old\r', '+new\r') })
})

test('a mode change is left for whole-file staging', () => {
  const diff = text('diff --git a/f b/f', 'old mode 100644', 'new mode 100755', 'index 1111111..2222222', '--- a/f', '+++ b/f', '@@ -1 +1 @@', '-a', '+b')
  expect(buildPatch(diff, [1, 2], 'stage')).toEqual({
    patch: text('diff --git a/f b/f', 'index 1111111..2222222', '--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-a', '+b'),
  })
})

test('part of a new file becomes a creation patch with just those lines', () => {
  const creation = ['diff --git a/n b/n', 'new file mode 100644', 'index 0000000..3333333', '--- /dev/null', '+++ b/n']
  const diff = text(...creation, '@@ -0,0 +1,3 @@', '+x', '+y', '+z')
  expect(buildPatch(diff, [2], 'stage')).toEqual({ patch: text(...creation, '@@ -0,0 +1,1 @@', '+y') })
})

test('only change rows can be selected, and at least one must be', () => {
  for (const lines of [[], [0], [1], [7], [99], [-1], [1.5], [3, 3.5]]) {
    expect(buildPatch(twoHunks, lines, 'stage')).toEqual({ refused: 'bad_lines' })
  }
})
