import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, followed, waitFor } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { GitHubAccount } from '../src/contract.ts'
import { githubPlugin, type GitHubPluginOptions } from '../src/server/plugin.ts'
import { stubGitHub } from './stub-github.ts'

let svc: TestService
let gh: Awaited<ReturnType<typeof stubGitHub>> | undefined
afterEach(async () => {
  await svc?.close()
  await gh?.close()
  gh = undefined
})

async function boot(dataDir?: string, options: GitHubPluginOptions = {}) {
  gh ??= await stubGitHub()
  svc = await bootService({ dataDir, plugins: [githubPlugin({ apiBase: gh!.base, webBase: gh!.base, clientId: 'client-xyz', syncIntervalMs: 0, ...options })] })
  return svc
}

async function connect() {
  const start = await svc.post('/v1/github/device/start', {})
  gh!.state.tokenResponses.push({ access_token: 'gho_test', scope: 'repo' })
  return svc.post('/v1/github/device/poll', { deviceCode: start.body.deviceCode })
}

/** Turns down the stored token, once the sync connecting started is done. */
async function revoke() {
  await svc.post('/v1/github/sync', {})
  gh!.state.validToken = 'something-else'
}

test('starts disconnected', async () => {
  await boot()
  expect((await svc.get('/v1/github/account')).body).toEqual({ connected: false })
})

test('the device flow shows a code, keeps polling while pending, then connects', async () => {
  await boot()
  const start = await svc.post('/v1/github/device/start', {})
  expect(start.body).toEqual({ deviceCode: 'dev-123', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 })
  expect(gh!.state.requests[0]!.body).toContain('client_id=client-xyz')

  expect((await svc.post('/v1/github/device/poll', { deviceCode: 'dev-123' })).body).toEqual({ status: 'pending', slowDown: false })
  gh!.state.tokenResponses.push({ error: 'slow_down' })
  expect((await svc.post('/v1/github/device/poll', { deviceCode: 'dev-123' })).body).toEqual({ status: 'pending', slowDown: true })

  const events = await svc.events()
  gh!.state.tokenResponses.push({ access_token: 'gho_test', scope: 'repo' })
  const done = await svc.post('/v1/github/device/poll', { deviceCode: 'dev-123' })
  const account: GitHubAccount = { connected: true, login: 'octocat', avatarUrl: 'https://avatars/octocat.png', scopes: ['repo', 'read:org', 'read:user'] }
  expect(done.body).toEqual({ status: 'connected', account })
  expect((await svc.get('/v1/github/account')).body).toEqual(account)
  await events.next((m) => m.channel === 'github:account')
  events.close()
})

test('denied and expired codes end the flow', async () => {
  await boot()
  gh!.state.tokenResponses.push({ error: 'access_denied' }, { error: 'expired_token' })
  expect((await svc.post('/v1/github/device/poll', { deviceCode: 'x' })).body).toEqual({ status: 'denied' })
  expect((await svc.post('/v1/github/device/poll', { deviceCode: 'x' })).body).toEqual({ status: 'expired' })
  expect((await svc.post('/v1/github/device/poll', {})).status).toBe(400)
})

test('the token is stored encrypted and survives a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-github-'))
  await boot(dataDir)
  await connect()
  const raw = readFileSync(join(dataDir, 'github.sqlite'))
  expect(raw.includes(Buffer.from('gho_test'))).toBe(false)
  await svc.close()
  await boot(dataDir)
  expect((await svc.get('/v1/github/account')).body).toMatchObject({ connected: true, login: 'octocat' })
})

test('disconnecting forgets the account', async () => {
  await boot()
  await connect()
  expect((await svc.del('/v1/github/account')).status).toBe(204)
  expect((await svc.get('/v1/github/account')).body).toEqual({ connected: false })
})

test('a token GitHub turns down twice in a row signs out, saying when', async () => {
  await boot(undefined, { now: () => 5_000 })
  await connect()
  await revoke()
  await svc.post('/v1/github/sync', {})
  expect((await svc.get('/v1/github/account')).body).toMatchObject({ connected: true })
  const events = await svc.events()
  await svc.post('/v1/github/sync', {})
  expect((await svc.get('/v1/github/account')).body).toEqual({ connected: false, signedOutAt: 5_000 })
  expect((await events.next((m) => m.channel === 'github:account')).payload).toEqual({ connected: false, signedOutAt: 5_000 })
  events.close()

  gh!.state.validToken = 'gho_test'
  await connect()
  expect((await svc.get('/v1/github/account')).body).toMatchObject({ connected: true })
  expect((await svc.del('/v1/github/account')).status).toBe(204)
  expect((await svc.get('/v1/github/account')).body).toEqual({ connected: false })
})

test('a token GitHub turns down once and then takes stays connected', async () => {
  await boot()
  await connect()
  await revoke()
  await svc.post('/v1/github/sync', {})
  gh!.state.validToken = 'gho_test'
  await svc.post('/v1/github/sync', {})
  gh!.state.validToken = 'something-else'
  await svc.post('/v1/github/sync', {})
  expect((await svc.get('/v1/github/account')).body).toMatchObject({ connected: true })
})

test('a turned-down token is asked about again shortly, without waiting for the next sync', async () => {
  await boot(undefined, { syncIntervalMs: 60 * 60_000, recheckMs: 10 })
  await connect()
  await revoke()
  const events = await svc.events()
  await svc.post('/v1/github/sync', {})
  expect((await events.next((m) => m.channel === 'github:account')).payload).toMatchObject({ connected: false, signedOutAt: expect.any(Number) })
  events.close()
})

test('pull request links hold while signed out and across a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-github-'))
  await boot(dataDir)
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const gone = await createWorktree(svc, project, { name: 'gone' })
  gh!.state.pulls.set('acme/widgets', [
    { number: 7, title: 'Feature', state: 'open', head: feature.branch },
    { number: 8, title: 'Gone', state: 'open', head: gone.branch },
  ])
  await svc.post('/v1/github/sync', {})
  expect((await prs())[feature.id]).toMatchObject({ number: 7, title: 'Feature' })

  await revoke()
  await svc.post('/v1/github/sync', {})
  await svc.post('/v1/github/sync', {})
  expect((await svc.get('/v1/github/account')).body).toMatchObject({ connected: false })
  expect((await prs())[feature.id]).toMatchObject({ number: 7 })
  expect((await svc.post(`/v1/worktrees/${gone.id}/archive`, { force: true })).status).toBe(200)
  await svc.close()

  await boot(dataDir)
  await svc.post('/v1/github/sync', {})
  const linked = await prs()
  expect(Object.keys(linked)).toEqual([feature.id])
  expect(linked[feature.id]).toMatchObject({ number: 7, title: 'Feature', state: 'open' })
  const rows = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(rows.find((w) => w.id === feature.id)!.prNumber).toBe(7)
})

async function projectWithRemote() {
  const repo = await initRepo()
  git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git')
  const project = await addProject(svc, repo)
  expect(project.githubRepo).toBe('acme/widgets')
  return project
}

const prs = async () => (await svc.get('/v1/github/prs')).body as Record<string, PullRequest>

test('worktrees, and the project folder, are linked to pull requests by head branch', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const shipped = await createWorktree(svc, project, { name: 'shipped' })
  const lonely = await createWorktree(svc, project, { name: 'lonely' })
  gh!.state.pulls.set('acme/widgets', [
    { number: 7, title: 'Feature', state: 'open', head: feature.branch },
    { number: 3, title: 'Old attempt', state: 'closed', head: feature.branch, updated_at: '2020-01-01T00:00:00Z' },
    { number: 5, title: 'Shipped', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: shipped.branch },
    { number: 9, title: 'Draft on main', state: 'open', draft: true, head: 'main' },
  ])
  const events = await svc.events()
  expect((await svc.post('/v1/github/sync', {})).status).toBe(204)
  await events.next((m) => m.channel === 'github:prs')
  events.close()

  const linked = await prs()
  expect(linked[feature.id]).toMatchObject({ number: 7, state: 'open', title: 'Feature', url: 'https://github.com/acme/widgets/pull/7', headBranch: feature.branch })
  expect(linked[shipped.id]).toMatchObject({ number: 5, state: 'merged' })
  expect(linked[lonely.id]).toBeUndefined()
  const rows = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  const primary = rows.find((w) => w.isPrimary)!
  expect(linked[primary.id]).toMatchObject({ number: 9, state: 'draft' })
  expect(primary.prNumber).toBe(9)
  expect(rows.find((w) => w.id === feature.id)!.prNumber).toBe(7)
  expect(gh!.state.requests.find((r) => r.body.includes('query OpenPulls'))!.auth).toBe('Bearer gho_test')
})

test('without a connection nothing is fetched', async () => {
  await boot()
  await projectWithRemote()
  await svc.post('/v1/github/sync', {})
  expect(await prs()).toEqual({})
  expect(gh!.state.requests.filter((r) => r.path.startsWith('/repos'))).toEqual([])
})

test('a new pull request shows up on the next sync', async () => {
  await boot()
  await connect()
  const project: Project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  await svc.post('/v1/github/sync', {})
  expect(await prs()).toEqual({})
  gh!.state.pulls.set('acme/widgets', [{ number: 11, title: 'Now', state: 'open', head: feature.branch }])
  await svc.post('/v1/github/sync', {})
  await waitFor(async () => (await prs())[feature.id]?.number === 11)
})

test('a worktree that had no pull request and gets an open one is announced once, with where it goes', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const shipped = await createWorktree(svc, project, { name: 'shipped' })
  const events = await svc.events()
  gh!.state.pulls.set('acme/widgets', [
    { number: 11, title: 'Now', state: 'open', head: feature.branch, base: 'develop', sha: 'f00d' },
    { number: 5, title: 'Shipped', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: shipped.branch },
  ])
  await svc.post('/v1/github/sync', {})
  await svc.post('/v1/github/sync', {})
  const linked = await events.next((m) => m.channel === 'github:pr-linked')
  expect(linked.payload).toEqual({
    worktreeId: feature.id,
    pr: { number: 11, title: 'Now', url: 'https://github.com/acme/widgets/pull/11', base: 'develop', head: feature.branch, headSha: 'f00d', author: 'octocat', draft: false, labels: [] },
    via: 'found',
  })

  gh!.state.pulls.set('acme/widgets', [])
  await svc.post('/v1/github/sync', {})
  gh!.state.pulls.set('acme/widgets', [{ number: 12, title: 'Again', state: 'open', head: feature.branch }])
  await svc.post('/v1/github/sync', {})
  expect((await events.next((m) => m.channel === 'github:pr-linked')).payload).toMatchObject({ worktreeId: feature.id, pr: { number: 12 } })
  expect(events.received.filter((m) => m.channel === 'github:pr-linked')).toEqual([])
  events.close()
})

test('a worktree’s open pull request is announced closed once it’s seen merged or closed, and one first seen that way is not', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const merging = await createWorktree(svc, project, { name: 'merging' })
  const dropped = await createWorktree(svc, project, { name: 'dropped' })
  const shipped = await createWorktree(svc, project, { name: 'shipped' })
  const merged = { merged_at: '2026-10-01T00:00:00Z' }
  gh!.state.pulls.set('acme/widgets', [
    { number: 11, title: 'Merging', state: 'open', head: merging.branch, labels: ['ui'] },
    { number: 12, title: 'Dropped', state: 'open', draft: true, head: dropped.branch },
    { number: 5, title: 'Shipped', state: 'closed', ...merged, head: shipped.branch },
  ])
  await svc.post('/v1/github/sync', {})
  const events = await svc.events()
  gh!.state.pulls.set('acme/widgets', [
    { number: 11, title: 'Merging', state: 'closed', ...merged, head: merging.branch, labels: ['ui'] },
    { number: 12, title: 'Dropped', state: 'closed', draft: true, head: dropped.branch },
    { number: 5, title: 'Shipped', state: 'closed', ...merged, head: shipped.branch },
  ])
  await svc.post('/v1/github/sync', {})
  await svc.post('/v1/github/sync', {})
  const closed = () => events.received.filter((m) => m.channel === 'github:pr-closed').map((m) => m.payload)
  await waitFor(async () => closed().length === 2)
  expect(closed()).toEqual([
    { worktreeId: merging.id, pr: expect.objectContaining({ number: 11, labels: ['ui'], draft: false }), merged: true },
    { worktreeId: dropped.id, pr: expect.objectContaining({ number: 12, draft: false }), merged: false },
  ])
  events.close()
})

test('a worktree that switches branch drops its pull request at once, and links one already open on the new branch as come with the switch', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  gh!.state.pulls.set('acme/widgets', [
    { number: 11, title: 'Feature', state: 'open', head: feature.branch },
    { number: 12, title: 'Theirs', state: 'open', head: 'theirs' },
  ])
  await svc.post('/v1/github/sync', {})
  await waitFor(async () => (await prs())[feature.id]?.number === 11)
  const events = await svc.events()

  git(feature.path, 'switch', '-q', '-c', 'theirs')
  await followed(svc, feature, 'theirs')
  expect((await prs())[feature.id]).toBeUndefined()
  await svc.post('/v1/github/sync', {})
  expect((await events.next((m) => m.channel === 'github:pr-linked')).payload).toMatchObject({ worktreeId: feature.id, pr: { number: 12 }, via: 'follow' })
  expect(((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]).find((w) => w.id === feature.id)!.prNumber).toBe(12)
  events.close()
})

test('a pull request opened on a branch after a worktree switched to it is announced as found', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  git(feature.path, 'switch', '-q', '-c', 'theirs')
  await followed(svc, feature, 'theirs')
  await svc.post('/v1/github/sync', {})
  const events = await svc.events()

  gh!.state.pulls.set('acme/widgets', [{ number: 12, title: 'Theirs', state: 'open', head: 'theirs' }])
  await svc.post('/v1/github/sync', {})
  expect((await events.next((m) => m.channel === 'github:pr-linked')).payload).toMatchObject({ worktreeId: feature.id, pr: { number: 12 }, via: 'found' })
  events.close()
})

test('a pull request unlinked and linked again isn’t announced again', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const events = await svc.events()
  const open = [{ number: 11, title: 'Now', state: 'open' as const, head: feature.branch }]
  gh!.state.pulls.set('acme/widgets', open)
  await svc.post('/v1/github/sync', {})
  await events.next((m) => m.channel === 'github:pr-linked')

  gh!.state.pulls.set('acme/widgets', [])
  await svc.post('/v1/github/sync', {})
  gh!.state.pulls.set('acme/widgets', open)
  await svc.post('/v1/github/sync', {})

  await waitFor(async () => (await prs())[feature.id]?.number === 11)
  expect(events.received.filter((m) => m.channel === 'github:pr-linked')).toEqual([])
  events.close()
})

test('a repo that fails to sync keeps its last links', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  gh!.state.pulls.set('acme/widgets', [{ number: 7, title: 'Feature', state: 'open', head: feature.branch }])
  await svc.post('/v1/github/sync', {})
  expect((await prs())[feature.id]?.number).toBe(7)
  gh!.state.failingRepos.add('acme/widgets')
  await svc.post('/v1/github/sync', {})
  expect((await prs())[feature.id]?.number).toBe(7)
  const rows = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(rows.find((w) => w.id === feature.id)!.prNumber).toBe(7)
})

test('a repo whose pull list GitHub can’t answer links each worktree by its own branch instead', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const twice = await createWorktree(svc, project, { name: 'twice' })
  const lonely = await createWorktree(svc, project, { name: 'lonely' })
  gh!.state.failingLists.add('acme/widgets')
  gh!.state.pulls.set('acme/widgets', [
    { number: 7, title: 'Feature', state: 'open', head: feature.branch },
    { number: 21, title: 'One', state: 'open', head: twice.branch },
    { number: 22, title: 'Two', state: 'open', head: twice.branch },
  ])
  await svc.post('/v1/github/sync', {})
  const linked = await prs()
  expect(linked[feature.id]).toMatchObject({ number: 7, title: 'Feature', state: 'open' })
  expect(linked[twice.id]).toBeUndefined()
  expect(linked[lonely.id]).toBeUndefined()
  const rows = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(rows.find((w) => w.id === feature.id)!.prNumber).toBe(7)
})

/** A worktree linked to pull request 7 by a sync that read the list, before the service stops. */
async function linkedThenStopped(dataDir: string) {
  await boot(dataDir)
  await connect()
  const project = await projectWithRemote()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  gh!.state.pulls.set('acme/widgets', [{ number: 7, title: 'Feature', state: 'open', head: feature.branch }])
  await svc.post('/v1/github/sync', {})
  expect((await prs())[feature.id]?.number).toBe(7)
  await svc.close()
  return { project, feature }
}

test('after a restart, a worktree keeps its pull request, merged since, when the list can’t be read', async () => {
  const { feature } = await linkedThenStopped(await mkdtemp(join(tmpdir(), 'gouda-github-')))
  gh!.state.pulls.set('acme/widgets', [{ number: 7, title: 'Feature', state: 'closed', merged_at: '2026-10-12T00:00:00Z', head: feature.branch }])
  gh!.state.failingLists.add('acme/widgets')
  await boot(svc.dataDir)
  await svc.post('/v1/github/sync', {})
  expect((await prs())[feature.id]).toMatchObject({ number: 7, state: 'merged' })
})

test('after a restart, a worktree whose pull request can’t be looked up at all keeps its number for next time', async () => {
  const { project, feature } = await linkedThenStopped(await mkdtemp(join(tmpdir(), 'gouda-github-')))
  gh!.state.failingRepos.add('acme/widgets')
  gh!.state.failures.push({ path: '/repos/acme/widgets/pulls/7', status: 502 })
  await boot(svc.dataDir)
  await svc.post('/v1/github/sync', {})
  const rows = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(rows.find((w) => w.id === feature.id)!.prNumber).toBe(7)
})

test('fork heads and branches with two open pull requests are never linked', async () => {
  await boot()
  await connect()
  const project = await projectWithRemote()
  const forked = await createWorktree(svc, project, { name: 'forked' })
  const twice = await createWorktree(svc, project, { name: 'twice' })
  const mixed = await createWorktree(svc, project, { name: 'mixed' })
  gh!.state.pulls.set('acme/widgets', [
    { number: 20, title: 'From a fork', state: 'open', head: forked.branch, headRepo: 'stranger/widgets' },
    { number: 21, title: 'One', state: 'open', head: twice.branch },
    { number: 22, title: 'Two', state: 'open', draft: true, head: twice.branch },
    { number: 23, title: 'Open', state: 'open', head: mixed.branch },
    { number: 24, title: 'Fork, same branch', state: 'open', head: mixed.branch, headRepo: 'stranger/widgets' },
  ])
  await svc.post('/v1/github/sync', {})
  const linked = await prs()
  expect(linked[forked.id]).toBeUndefined()
  expect(linked[twice.id]).toBeUndefined()
  expect(linked[mixed.id]?.number).toBe(23)
})
