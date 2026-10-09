import { expect, test } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { primaryRemote, remoteActions } from './remote.ts'

const git = (status: Partial<GitStatus>): GitStatus => ({ branch: 'feature', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', operation: null, conflicted: 0, ...status })

test('the main action is the obvious next step, with behind beating ahead', () => {
  expect(primaryRemote(git({ upstream: null, ahead: 0 }))).toBe('publish')
  expect(primaryRemote(git({ behind: 2 }))).toBe('pull')
  expect(primaryRemote(git({ ahead: 1, behind: 1 }))).toBe('pull')
  expect(primaryRemote(git({ ahead: 3 }))).toBe('push')
  expect(primaryRemote(git({}))).toBe('fetch')
})

test('each action names the git it runs against origin’s copy of the branch', () => {
  const actions = remoteActions(git({}))
  expect(actions.fetch.command).toBe('git fetch origin')
  expect(actions.pull.command).toBe('git fetch origin && git merge --ff-only origin/feature')
  expect(actions.push.command).toBe('git push --set-upstream origin HEAD:feature')
  expect(actions.publish.command).toBe(actions.push.command)
})

test('pull needs origin to have the branch, and push needs something to send', () => {
  expect(remoteActions(git({ upstream: null })).pull.blocked).toMatch(/no copy/)
  expect(remoteActions(git({})).push.blocked).toMatch(/every commit/)
  expect(remoteActions(git({ ahead: 1 })).push.blocked).toBeNull()
  expect(remoteActions(git({})).pull.blocked).toBeNull()
})
