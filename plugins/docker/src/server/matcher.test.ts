import { expect, test } from 'vitest'
import { containerBelongsToWorktree } from './matcher.ts'

const WT = '/Users/x/code/shop.worktrees/fix-checkout'

test.each([
  [WT, WT, true],
  [WT, `${WT}/`, true],
  [WT, `${WT}/./services/api`, true],
  [WT, `${WT}-other`, false],
  [WT, '/Users/x/code/shop.worktrees/fix', false],
  [WT, '/elsewhere', false],
  [WT, `${WT}/nested/../../foreign`, false],
  [WT, 'relative/path', false],
  [WT, null, false],
  [WT, '', false],
  [null, WT, false],
  ['', WT, false],
  ['relative', 'relative/sub', false],
  ['/', '/foreign', false],
  [WT, `${WT}\0/child`, false],
  ['C:\\Worktrees\\Task', 'c:/worktrees/task/service/', true],
  ['C:\\Worktrees\\Task', 'C:\\Worktrees\\Task-other', false],
  ['C:\\Worktrees\\Task', 'C:\\Worktrees\\Task\\..\\foreign', false],
  ['C:\\Worktrees\\Task', 'C:Worktrees\\Task', false],
  ['C:\\Worktrees\\Task', 'D:\\Worktrees\\Task', false],
  ['\\\\host\\share\\task', '//HOST/share/task/service', true],
  ['\\\\host\\share\\task', '//host/share/task-other', false],
])('worktree %s and working dir %s => %s', (worktreePath, composeWorkingDir, expected) => {
  expect(containerBelongsToWorktree({ composeWorkingDir }, worktreePath)).toBe(expected)
})
