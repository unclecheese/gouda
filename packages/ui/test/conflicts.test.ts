import { history, undo } from '@codemirror/commands'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import { expect, test } from 'vitest'
import { adjacentConflict, conflictLabel, conflictResolver, conflictsOf, keepAllConflicts, keepConflict } from '../src/code-editor/conflicts.ts'

const twoWay = 'a\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> 9bf09c2 (feat)\nb\n'
const threeWay = '<<<<<<< HEAD\nx1\nx2\n||||||| base\nold\n=======\ny\n>>>>>>> side\nend'

const stateOf = (doc: string, labels?: { ours: string; theirs: string }) => EditorState.create({ doc, extensions: [conflictResolver(labels), history()] })
const apply = (state: EditorState, spec: TransactionSpec) => state.update(spec).state

test('the blocks follow the text as it changes', () => {
  let state = stateOf(twoWay)
  expect(conflictsOf(state).map((block) => block.open)).toEqual([2])
  state = apply(state, { changes: { from: 0, insert: '<<<<<<< a\n=======\n>>>>>>> b\n' } })
  expect(conflictsOf(state).map((block) => block.open)).toEqual([1, 5])
  expect(conflictsOf(EditorState.create({ doc: twoWay }))).toEqual([])
})

test('keeping one side swaps the block for that side, without the base', () => {
  const state = stateOf(threeWay)
  const [block] = conflictsOf(state)
  expect(apply(state, keepConflict(state, block!, 'ours')).sliceDoc()).toBe('x1\nx2\nend')
  expect(apply(state, keepConflict(state, block!, 'theirs')).sliceDoc()).toBe('y\nend')
  expect(apply(state, keepConflict(state, block!, 'both')).sliceDoc()).toBe('x1\nx2\ny\nend')
})

test('keeping an empty side removes the block and its line break', () => {
  const state = stateOf('a\n<<<<<<< HEAD\n=======\ny\n>>>>>>> side\nb')
  expect(apply(state, keepConflict(state, conflictsOf(state)[0]!, 'ours')).sliceDoc()).toBe('a\nb')
  const last = stateOf('a\n<<<<<<< HEAD\n=======\ny\n>>>>>>> side')
  expect(apply(last, keepConflict(last, conflictsOf(last)[0]!, 'ours')).sliceDoc()).toBe('a')
})

test('CRLF text keeps its line breaks', () => {
  const state = EditorState.create({
    doc: '<<<<<<< HEAD\r\nx1\r\nx2\r\n=======\r\ny\r\n>>>>>>> side\r\nend',
    extensions: [EditorState.lineSeparator.of('\r\n'), conflictResolver()],
  })
  const kept = apply(state, keepConflict(state, conflictsOf(state)[0]!, 'both'))
  expect(kept.sliceDoc()).toBe('x1\r\nx2\r\ny\r\nend')
})

test('keeping one side for every block is one undoable edit', () => {
  const state = stateOf(`${twoWay}${threeWay}`)
  const kept = apply(state, keepAllConflicts(state, 'theirs'))
  expect(kept.sliceDoc()).toBe('a\ntheirs\nb\ny\nend')
  let undone = kept
  undo({ state: kept, dispatch: (tr) => (undone = tr.state) })
  expect(undone.sliceDoc()).toBe(`${twoWay}${threeWay}`)
})

test('labels come from the sides when known, else from the marker text, else the side', () => {
  const state = stateOf(twoWay)
  const [block] = conflictsOf(state)
  expect(conflictLabel(state, 'ours', block)).toBe('HEAD')
  expect(conflictLabel(state, 'theirs', block)).toBe('9bf09c2 (feat)')
  const named = stateOf(twoWay, { ours: 'origin/main', theirs: 'Your commit 9bf09c2 feat' })
  expect(conflictLabel(named, 'ours', block)).toBe('origin/main')
  expect(conflictLabel(named, 'theirs', block)).toBe('Your commit 9bf09c2 feat')
  const bare = stateOf('<<<<<<<\n=======\n>>>>>>>\n')
  expect(conflictLabel(bare, 'ours', conflictsOf(bare)[0])).toBe('ours')
})

test('the next and previous blocks wrap around', () => {
  const state = stateOf(`${twoWay}${twoWay}`)
  const at = (line: number) => state.doc.line(line).from
  expect(adjacentConflict(state, at(1), 1)?.open).toBe(2)
  expect(adjacentConflict(state, at(2), 1)?.open).toBe(9)
  expect(adjacentConflict(state, at(10), 1)?.open).toBe(2)
  expect(adjacentConflict(state, at(10), -1)?.open).toBe(9)
  expect(adjacentConflict(state, at(9), -1)?.open).toBe(2)
  expect(adjacentConflict(state, at(1), -1)?.open).toBe(9)
  expect(adjacentConflict(stateOf('plain'), 0, 1)).toBeNull()
})
