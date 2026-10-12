import { expect, test } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { primaryRemote, pushToActions, remoteActions } from './remote.ts'

const git = (status: Partial<GitStatus>): GitStatus => ({ branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0, ...status })

test('the main action is the obvious next step, with behind beating ahead', () => {
  expect(primaryRemote(git({ upstream: null, ahead: 0 }))).toBe('publish')
  expect(primaryRemote(git({ behind: 2 }))).toBe('pull')
  expect(primaryRemote(git({ ahead: 1, behind: 1 }))).toBe('pull')
  expect(primaryRemote(git({ ahead: 3 }))).toBe('push')
  expect(primaryRemote(git({}))).toBe('fetch')
})

test('each action names the git it runs against origin’s copy of the branch', () => {
  const actions = remoteActions(git({}), 'main')
  expect(actions.fetch.command).toBe('git fetch origin')
  expect(actions.pull.command).toBe('git fetch origin && git merge --ff-only origin/feature')
  expect(actions.push.command).toBe('git push --set-upstream origin HEAD:feature')
  expect(actions.publish.command).toBe(actions.push.command)
})

test('pull needs origin to have the branch, and push needs something to send', () => {
  expect(remoteActions(git({ upstream: null }), 'main').pull.blocked).toMatch(/no copy/)
  expect(remoteActions(git({}), 'main').push.blocked).toMatch(/every commit/)
  expect(remoteActions(git({ ahead: 1 }), 'main').push.blocked).toBeNull()
  expect(remoteActions(git({}), 'main').pull.blocked).toBeNull()
})

test('rebasing names the git it runs against origin’s copy of the branch, or of the default branch', () => {
  const actions = remoteActions(git({}), 'trunk')
  expect(actions['pull-rebase'].command).toBe('git fetch origin && git rebase origin/feature')
  expect(actions.rebase).toMatchObject({ label: 'Rebase on trunk', command: 'git fetch origin && git rebase origin/trunk' })
  expect(actions['force-push']).toMatchObject({ command: 'git push --force-with-lease --set-upstream origin HEAD:feature', confirm: 'Force push?' })
})

test('Rebase on <default> and Merge <default> name the base remote', () => {
  expect(remoteActions(git({}), 'main', 'upstream').rebase.command).toBe('git fetch upstream && git rebase upstream/main')
  expect(remoteActions(git({}), 'main', 'upstream').merge).toMatchObject({
    label: 'Merge main into this branch',
    route: 'merge',
    command: 'git fetch upstream && git merge --no-edit upstream/main',
  })
})

test('a rebase needs a tree with nothing uncommitted, and a force push needs something to replace', () => {
  expect(remoteActions(git({ modified: 1 }), 'main')['pull-rebase'].blocked).toMatch(/Commit or discard/)
  expect(remoteActions(git({ modified: 1 }), 'main').rebase.blocked).toMatch(/Commit or discard/)
  expect(remoteActions(git({ modified: 1 }), 'main').merge.blocked).toMatch(/Commit or discard/)
  expect(remoteActions(git({ untracked: 1 }), 'main').rebase.blocked).toBeNull()
  expect(remoteActions(git({}), 'main')['force-push'].blocked).toMatch(/already matches/)
  expect(remoteActions(git({ upstream: null }), 'main')['force-push'].blocked).toMatch(/no copy/)
  expect(remoteActions(git({ ahead: 1, behind: 1 }), 'main')['force-push'].blocked).toBeNull()
})

test('while a rebase or merge is in progress, every remote action says why it can’t run', () => {
  const actions = remoteActions(git({ operation: 'rebase', behind: 2 }), 'main')
  expect(primaryRemote(git({ operation: 'merge', upstream: null }))).toBe('fetch')
  for (const action of Object.values(actions)) expect(action.blocked).toBe('A rebase is in progress. Continue or abort it first.')
})

test('every action names the push remote when it isn’t origin, and Fetch takes the base remote too', () => {
  const actions = remoteActions(git({ remote: 'fork', upstream: 'fork/feature' }), 'main', 'upstream')
  expect(actions.fetch.command).toBe('git fetch --multiple fork upstream')
  expect(actions.pull.command).toBe('git fetch fork && git merge --ff-only fork/feature')
  expect(actions['pull-rebase'].command).toBe('git fetch fork && git rebase fork/feature')
  expect(actions.push.command).toBe('git push --set-upstream fork HEAD:feature')
  expect(actions['force-push'].command).toBe('git push --force-with-lease --set-upstream fork HEAD:feature')
  expect(remoteActions(git({ remote: 'fork', upstream: null }), 'main').pull.blocked).toBe('fork has no copy of this branch yet.')
  expect(remoteActions(git({ remote: 'fork', upstream: 'fork/feature' }), 'main').push.blocked).toBe('fork has every commit on this branch.')
  expect(remoteActions(git({ remote: 'fork', upstream: 'fork/feature' }), 'main')['force-push'].blocked).toBe("fork's copy already matches this branch.")
})

test('Fetch all remotes fetches every remote and prunes', () => {
  expect(remoteActions(git({}), 'main')['fetch-all']).toMatchObject({ label: 'Fetch all remotes', route: 'fetch', body: { all: true }, command: 'git fetch --all --prune' })
})

test('Push to… offers each remote, pushing there and keeping it as the push remote', () => {
  const [, fork] = pushToActions(git({}), ['origin', 'fork'])
  expect(fork).toMatchObject({ label: 'fork', route: 'push', body: { remote: 'fork' }, blocked: null })
  expect(fork!.command).toBe('git push --set-upstream fork HEAD:feature && git config branch.feature.pushRemote fork')
  expect(pushToActions(git({ operation: 'rebase' }), ['fork'])[0]!.blocked).toMatch(/rebase is in progress/)
})
