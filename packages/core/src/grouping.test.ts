import { expect, test } from 'vitest'
import type { PullRequest } from '@gouda/protocol/domain.ts'
import { groupOf, GROUP_ORDER } from './grouping.ts'

const pr = (state: PullRequest['state']): PullRequest => ({ number: 1, title: 't', url: 'u', state, headBranch: 'b', updatedAt: 0 })

test('archived wins over everything', () => {
  expect(groupOf({ archivedAt: 1 }, pr('merged'))).toBe('archived')
})

test('a merged PR puts the worktree in merged', () => {
  expect(groupOf({ archivedAt: null }, pr('merged'))).toBe('merged')
})

test('an open, non-draft PR is awaiting feedback', () => {
  expect(groupOf({ archivedAt: null }, pr('open'))).toBe('awaiting_feedback')
})

test('no PR, a draft, or a closed PR stays in progress', () => {
  expect(groupOf({ archivedAt: null }, null)).toBe('in_progress')
  expect(groupOf({ archivedAt: null }, pr('draft'))).toBe('in_progress')
  expect(groupOf({ archivedAt: null }, pr('closed'))).toBe('in_progress')
})

test('groups render in lifecycle order', () => {
  expect(GROUP_ORDER).toEqual(['in_progress', 'awaiting_feedback', 'merged', 'archived'])
})
