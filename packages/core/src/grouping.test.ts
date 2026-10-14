import { expect, test } from 'vitest'
import type { PullRequest } from '@gouda/protocol/domain.ts'
import { groupOf, GROUP_ORDER, isReview, REVIEW_GROUP_ORDER, reviewGroupOf } from './grouping.ts'

const pr = (state: PullRequest['state'], theirs: Partial<PullRequest> = {}): PullRequest =>
  ({ number: 1, title: 't', url: 'u', state, headBranch: 'b', updatedAt: 0, author: 'me', mine: true, review: null, ...theirs })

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

test('a worktree on someone else’s pull request is a review, but never the project folder', () => {
  const theirs = pr('open', { author: 'ana', mine: false, review: 'reviewing' })
  expect(isReview({ isPrimary: false }, theirs)).toBe(true)
  expect(isReview({ isPrimary: true }, theirs)).toBe(false)
  expect(isReview({ isPrimary: false }, pr('open'))).toBe(false)
  expect(isReview({ isPrimary: false }, null)).toBe(false)
})

test('a review groups by where the user’s review stands until it’s merged, or closed unmerged', () => {
  expect(reviewGroupOf(pr('open', { mine: false, review: 'in_revision' }))).toBe('in_revision')
  expect(reviewGroupOf(pr('draft', { mine: false, review: 'approved' }))).toBe('approved')
  expect(reviewGroupOf(pr('merged', { mine: false, review: 'approved' }))).toBe('merged')
  expect(reviewGroupOf(pr('closed', { mine: false, review: 'reviewing' }))).toBe('closed')
})

test('review groups render in the order a review goes through', () => {
  expect(REVIEW_GROUP_ORDER).toEqual(['reviewing', 'in_revision', 'approved', 'merged', 'closed'])
})
