import { expect, test } from 'vitest'
import { parseWorktreeList, worktreePath } from './list.ts'

test('parses porcelain output, including detached and bare entries', () => {
  const out = [
    'worktree /repo', 'HEAD abc', 'branch refs/heads/main', '',
    'worktree /repo.worktrees/feat-x', 'HEAD def', 'branch refs/heads/feat/x', '',
    'worktree /repo.worktrees/detached', 'HEAD 123', 'detached', '',
    'worktree /bare', 'bare', '',
    'worktree /gone', 'HEAD abc', 'branch refs/heads/gone', 'prunable gitdir file points to non-existent location', '',
  ].join('\n')
  expect(parseWorktreeList(out)).toEqual([
    { path: '/repo', branch: 'main', bare: false, prunable: false },
    { path: '/repo.worktrees/feat-x', branch: 'feat/x', bare: false, prunable: false },
    { path: '/repo.worktrees/detached', branch: null, bare: false, prunable: false },
    { path: '/bare', branch: null, bare: true, prunable: false },
    { path: '/gone', branch: 'gone', bare: false, prunable: true },
  ])
})

test('worktrees live in a sibling folder named after the repo', () => {
  expect(worktreePath('/Users/a/code/widgets', 'feat/thing')).toBe('/Users/a/code/widgets.worktrees/feat-thing')
  expect(worktreePath('/Users/a/code/widgets/', 'fix')).toBe('/Users/a/code/widgets.worktrees/fix')
})
