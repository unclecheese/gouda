import { expect, test } from 'vitest'
import { conflictBlocks, conflictKind, conflictMarkers, conflictSides } from './conflicts.ts'

const head = '1'.repeat(40)
const other = '2'.repeat(40)
const onto = '3'.repeat(40)

test('a merge names the current branch and the branch merged in', () => {
  expect(conflictSides({ operation: 'merge', branch: 'feature', head, other: { sha: other, name: 'origin/main' } })).toEqual({
    ours: { label: 'feature', sha: head },
    theirs: { label: 'origin/main', sha: other },
  })
})

test('a rebase names what it replays onto as ours, and the commit being replayed as theirs', () => {
  const sides = conflictSides({ operation: 'rebase', branch: 'feature', head, onto: { sha: onto, name: 'origin/main' }, other: { sha: other, subject: 'feat' } })
  expect(sides).toEqual({
    ours: { label: 'origin/main', sha: onto },
    theirs: { label: 'Your commit 2222222 feat', sha: other },
  })
})

test('a cherry-pick and a revert name the commit they bring in', () => {
  expect(conflictSides({ operation: 'cherry-pick', branch: 'main', head, other: { sha: other, subject: 'Fix it' } })).toEqual({
    ours: { label: 'main', sha: head },
    theirs: { label: 'Picked commit 2222222 Fix it', sha: other },
  })
  expect(conflictSides({ operation: 'revert', branch: 'main', head, other: { sha: other, subject: 'Add it' } }).theirs).toEqual({
    label: 'Revert of 2222222 Add it',
    sha: other,
  })
})

test('with no operation, as a stash that conflicted leaves it, ours is the branch and theirs the stashed changes', () => {
  expect(conflictSides({ operation: null, branch: 'main', head })).toEqual({ ours: { label: 'main', sha: head }, theirs: { label: 'Stashed changes' } })
  expect(conflictSides({ operation: null, branch: null, head }).ours).toEqual({ label: '1111111', sha: head })
})

test('a rebase past its first commit names ours as what it replays onto plus the commits replayed so far', () => {
  const facts = { operation: 'rebase' as const, branch: 'feature', head, onto: { sha: onto, name: 'origin/main' }, other: { sha: other, subject: 'feat' } }
  expect(conflictSides({ ...facts, replayed: 0 }).ours).toEqual({ label: 'origin/main', sha: onto })
  expect(conflictSides({ ...facts, replayed: 1 }).ours).toEqual({ label: 'origin/main + 1 replayed commit', sha: head })
  expect(conflictSides({ ...facts, replayed: 3 }).ours).toEqual({ label: 'origin/main + 3 replayed commits', sha: head })
})

test('a commit no ref names reads as its short SHA, and a detached HEAD as its own', () => {
  expect(conflictSides({ operation: 'merge', branch: null, head, other: { sha: other } })).toEqual({
    ours: { label: '1111111', sha: head },
    theirs: { label: '2222222', sha: other },
  })
  expect(conflictSides({ operation: 'rebase', branch: 'feature', head, onto: { sha: onto } }).ours).toEqual({ label: '3333333', sha: onto })
})

test('a side git no longer names still gets a label', () => {
  expect(conflictSides({ operation: 'cherry-pick', branch: 'main', head }).theirs).toEqual({ label: 'Picked commit' })
  expect(conflictSides({ operation: 'merge', branch: 'main', head: null }).ours).toEqual({ label: 'main' })
})

test('porcelain XY codes read as kinds, and anything else as none', () => {
  expect(['UU', 'AA', 'DU', 'UD', 'AU', 'UA', 'DD'].map(conflictKind)).toEqual([
    'both-modified',
    'both-added',
    'deleted-by-us',
    'deleted-by-them',
    'added-by-us',
    'added-by-them',
    'both-deleted',
  ])
  expect(conflictKind('M.')).toBeNull()
})

test('markers count each whole block, two- or three-way, and give the first one’s line', () => {
  const text = [
    'one',
    '<<<<<<< HEAD',
    'ours',
    '=======',
    'theirs',
    '>>>>>>> side',
    'two',
    '<<<<<<< origin/main',
    'ours',
    '||||||| base',
    'base',
    '=======',
    'theirs',
    '>>>>>>> Your commit 2222222 feat',
  ].join('\n')
  expect(conflictMarkers(text)).toEqual({ count: 2, line: 2 })
})

test('CRLF markers count too', () => {
  expect(conflictMarkers('a\r\n<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> side\r\n')).toEqual({ count: 1, line: 2 })
})

test('marker-like text that never closes a block, or is longer than a marker, doesn’t count', () => {
  expect(conflictMarkers('<<<<<<< HEAD\nx\n>>>>>>> side\n')).toEqual({ count: 0, line: null })
  expect(conflictMarkers('<<<<<<<< x\n=======\n>>>>>>>> y\n')).toEqual({ count: 0, line: null })
  expect(conflictMarkers('=======\n>>>>>>> side\n')).toEqual({ count: 0, line: null })
  expect(conflictMarkers('<<<<<<< a\n<<<<<<< b\nx\n=======\ny\n>>>>>>> c\n')).toEqual({ count: 1, line: 2 })
})

test('a two-way block gives its marker lines and the text after each marker, with no base', () => {
  expect(conflictBlocks(['a', '<<<<<<< HEAD', 'x', '=======', 'y', '>>>>>>> 9bf09c2 (feat)', 'b'])).toEqual([
    { open: 2, base: null, separator: 4, close: 6, ours: 'HEAD', theirs: '9bf09c2 (feat)' },
  ])
})

test('a three-way block gives its base line, and a bare marker has an empty label', () => {
  const lines = ['<<<<<<<', 'x', '||||||| parent of 9bf09c2 (feat)', 'o', '=======', 'y', '>>>>>>>', '<<<<<<< a', '=======', '>>>>>>> b']
  expect(conflictBlocks(lines)).toEqual([
    { open: 1, base: 3, separator: 5, close: 7, ours: '', theirs: '' },
    { open: 8, base: null, separator: 9, close: 10, ours: 'a', theirs: 'b' },
  ])
})

test('CRLF lines parse like LF ones', () => {
  expect(conflictBlocks('<<<<<<< HEAD\r\nx\r\n||||||| base\r\no\r\n=======\r\ny\r\n>>>>>>> side\r\n'.split('\n'))).toEqual([
    { open: 1, base: 3, separator: 5, close: 7, ours: 'HEAD', theirs: 'side' },
  ])
})

test('marker-like text inside a block stays text, and indented or longer markers are never markers', () => {
  const lines = ['  <<<<<<< a', '<<<<<<< a', '|||||||x', '=======', '||||||| late', '=======', '>>>>>>>> long', '>>>>>>> b']
  expect(conflictBlocks(lines)).toEqual([{ open: 2, base: null, separator: 4, close: 8, ours: 'a', theirs: 'b' }])
})
