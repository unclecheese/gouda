import { expect, test } from 'vitest'
import { conflictKind, conflictMarkers, conflictSides } from './conflicts.ts'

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

test('with no operation the sides are the changes and the stash', () => {
  expect(conflictSides({ operation: null, branch: 'main', head })).toEqual({ ours: { label: 'Your changes' }, theirs: { label: 'Stash' } })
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
