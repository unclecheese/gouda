import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import type { PullDetail } from '../src/contract.ts'
import { bootGitHub, graphqlCalls, PR, widgetsProject } from './support.ts'
import { stubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

async function mirrored(extra: Parameters<typeof stubDetail>[1] = {}) {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, extra))
  await env.svc.get(`${PR}/7`)
  return env
}

const read = async () => (await env.svc.get(`${PR}/7`)).body as PullDetail
const lastRequest = (method: string, path: string) => env.gh.state.requests.filter((r) => r.method === method && r.path === path).at(-1)

async function expectSynced(action: () => Promise<{ status: number; body: unknown }>) {
  const events = await env.svc.events()
  const res = await action()
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const synced = await events.next((m) => m.channel === 'github:pr-synced')
  events.close()
  expect(synced.payload).toMatchObject({ repo: 'acme/widgets', number: 7 })
  return res
}

test('merging puts the pull with the chosen method and marks it merged', async () => {
  await mirrored()
  await expectSynced(() => env.svc.post(`${PR}/7/merge`, { method: 'squash' }))
  expect(JSON.parse(lastRequest('PUT', '/repos/acme/widgets/pulls/7/merge')!.body)).toEqual({ merge_method: 'squash' })
  expect((await read()).pull!.state).toBe('merged')
})

test("a merge GitHub refuses is merge_failed, and a bad method isn't sent", async () => {
  await mirrored()
  env.gh.state.failures.push({ path: '/repos/acme/widgets/pulls/7/merge', status: 405, body: { message: 'Pull Request is not mergeable' } })
  const res = await env.svc.post(`${PR}/7/merge`, { method: 'squash' })
  expect([res.status, res.body.error]).toEqual([409, 'merge_failed'])
  expect((await env.svc.post(`${PR}/7/merge`, { method: 'yolo' })).status).toBe(400)
  expect((await read()).pull!.state).toBe('open')
})

test('auto-merge turns on and off through GraphQL by node id', async () => {
  await mirrored({ mergeStateStatus: 'BLOCKED' })
  await expectSynced(() => env.svc.post(`${PR}/7/auto-merge`, { method: 'rebase' }))
  const enable = JSON.parse(graphqlCalls(env.gh).at(-1)!.body)
  expect(enable.query).toContain('enablePullRequestAutoMerge')
  expect(enable.variables).toEqual({ id: 'PR_7', m: 'REBASE' })
  expect((await read()).pull!.autoMergeEnabled).toBe(true)

  await expectSynced(() => env.svc.del(`${PR}/7/auto-merge`))
  expect(JSON.parse(graphqlCalls(env.gh).at(-1)!.body).query).toContain('disablePullRequestAutoMerge')
  expect((await read()).pull!.autoMergeEnabled).toBe(false)
})

test("a repo that doesn't allow auto-merge says so", async () => {
  await mirrored()
  env.gh.state.graphqlErrors = ['Auto merge is not allowed for this repository']
  const res = await env.svc.post(`${PR}/7/auto-merge`, { method: 'squash' })
  expect([res.status, res.body.error]).toEqual([422, 'auto_merge_not_allowed'])
})

test('draft and ready flip through GraphQL', async () => {
  await mirrored({ isDraft: true })
  await expectSynced(() => env.svc.post(`${PR}/7/draft`, { draft: false }))
  expect(JSON.parse(graphqlCalls(env.gh).at(-1)!.body).query).toContain('markPullRequestReadyForReview')
  expect((await read()).pull!.draft).toBe(false)
  await expectSynced(() => env.svc.post(`${PR}/7/draft`, { draft: true }))
  expect(JSON.parse(graphqlCalls(env.gh).at(-1)!.body).query).toContain('convertPullRequestToDraft')
  expect((await read()).pull!.draft).toBe(true)
})

test('close and reopen patch the state', async () => {
  await mirrored()
  await expectSynced(() => env.svc.post(`${PR}/7/close`))
  expect(JSON.parse(lastRequest('PATCH', '/repos/acme/widgets/pulls/7')!.body)).toEqual({ state: 'closed' })
  expect((await read()).pull!.state).toBe('closed')
  await expectSynced(() => env.svc.post(`${PR}/7/reopen`))
  expect(JSON.parse(lastRequest('PATCH', '/repos/acme/widgets/pulls/7')!.body)).toEqual({ state: 'open' })
  expect((await read()).pull!.state).toBe('open')
})

test("writes on a pull that isn't mirrored yet say it hasn't finished loading", async () => {
  env = await bootGitHub()
  const res = await env.svc.post(`${PR}/7/draft`, { draft: false })
  expect([res.status, res.body.error]).toEqual([409, 'node_id_unknown'])
})

test('write failures use the error taxonomy', async () => {
  await mirrored()
  env.gh.state.failures.push({ path: '/repos/acme/widgets/pulls/7', status: 403, headers: { 'x-github-sso': 'required' } })
  const res = await env.svc.post(`${PR}/7/close`)
  expect([res.status, res.body.error]).toEqual([403, 'sso'])
})

async function conflictingRepos() {
  const origin = await initRepo({ name: 'origin' })
  await writeFile(join(origin, 'shared.txt'), 'base\n')
  await writeFile(join(origin, 'other.txt'), 'base\n')
  git(origin, 'add', '.')
  git(origin, 'commit', '-q', '-m', 'base')
  git(origin, 'checkout', '-q', '-b', 'feature')
  await writeFile(join(origin, 'shared.txt'), 'theirs\n')
  await writeFile(join(origin, 'other.txt'), 'theirs\n')
  git(origin, 'commit', '-q', '-am', 'feature change')
  git(origin, 'update-ref', 'refs/pull/7/head', 'feature')
  git(origin, 'checkout', '-q', 'main')
  await writeFile(join(origin, 'shared.txt'), 'ours\n')
  await writeFile(join(origin, 'other.txt'), 'ours\n')
  git(origin, 'commit', '-q', '-am', 'main change')
  return origin
}

test('conflicting files are worked out locally against the project checkout', async () => {
  await mirrored({ mergeable: 'CONFLICTING', baseRefName: 'main' })
  const origin = await conflictingRepos()
  const { repo } = await widgetsProject(env.svc)
  git(repo, 'remote', 'set-url', 'origin', origin)
  const res = await env.svc.get(`${PR}/7/conflicts`)
  expect(res.body).toEqual({ available: true, files: ['other.txt', 'shared.txt'] })
  expect(git(repo, 'branch', '--list')).toBe('* main')
})

test('without a checkout of the repo, conflicts are unavailable', async () => {
  await mirrored({ mergeable: 'CONFLICTING' })
  expect((await env.svc.get(`${PR}/7/conflicts`)).body).toEqual({ available: false, files: [] })
})
