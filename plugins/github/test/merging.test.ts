import { afterEach, expect, test } from 'vitest'
import type { PullRequest } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { PullDetail } from '../src/contract.ts'
import { bootGitHub, connectGitHub, graphqlCalls, PR, widgetsProject } from './support.ts'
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
const sent = (method: string, path: string) => JSON.parse(lastRequest(method, path)!.body)

test('merge sends the head commit Gouda last read', async () => {
  await mirrored({ headRefOid: 'aaa111' })
  const res = await env.svc.post(`${PR}/7/merge`, { method: 'squash' })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  expect(sent('PUT', '/repos/acme/widgets/pulls/7/merge')).toEqual({ merge_method: 'squash', sha: 'aaa111' })
  expect((await read()).pull!.state).toBe('merged')
})

test('a head that moved is head_moved, and the pull is read again', async () => {
  await mirrored({ headRefOid: 'aaa111' })
  env.gh.state.details.get('acme/widgets#7')!.headRefOid = 'bbb222'
  const res = await env.svc.post(`${PR}/7/merge`, { method: 'merge' })
  expect([res.status, res.body.error]).toEqual([409, 'head_moved'])
  const pull = (await read()).pull!
  expect([pull.state, pull.headSha]).toEqual(['open', 'bbb222'])
})

test("a pull GitHub won't merge is not_mergeable, in GitHub's words", async () => {
  await mirrored()
  env.gh.state.failures.push({ path: '/repos/acme/widgets/pulls/7/merge', status: 405, body: { message: 'At least 1 approving review is required by reviewers with write access.' } })
  const res = await env.svc.post(`${PR}/7/merge`, { method: 'squash' })
  expect([res.status, res.body.error, res.body.message]).toEqual([409, 'not_mergeable', 'At least 1 approving review is required by reviewers with write access.'])
  expect((await read()).pull!.state).toBe('open')
})

test("the repo's merge settings come from one GraphQL query, cached", async () => {
  env = await bootGitHub()
  env.gh.state.repoSettings.set('acme/widgets', { mergeCommitAllowed: false, rebaseMergeAllowed: true, autoMergeAllowed: true, deleteBranchOnMerge: true, viewerDefaultMergeMethod: 'REBASE' })
  const res = await env.svc.get('/v1/github/repos/acme/widgets/merge-settings')
  expect(res.body).toEqual({ methods: ['squash', 'rebase'], defaultMethod: 'rebase', autoMergeAllowed: true, deleteBranchOnMerge: true, defaultBranch: 'main' })
  const calls = graphqlCalls(env.gh).length
  await env.svc.get('/v1/github/repos/Acme/Widgets/merge-settings')
  expect(graphqlCalls(env.gh).length).toBe(calls)
  env.clock.now += 61 * 60_000
  await env.svc.get('/v1/github/repos/acme/widgets/merge-settings')
  expect(graphqlCalls(env.gh).length).toBe(calls + 1)
})

test('merge settings are held per account, since the default method is each viewer’s own', async () => {
  env = await bootGitHub()
  env.gh.state.repoSettings.set('acme/widgets', { viewerDefaultMergeMethod: 'REBASE' })
  expect((await env.svc.get('/v1/github/repos/acme/widgets/merge-settings')).body).toMatchObject({ defaultMethod: 'rebase' })

  env.gh.state.login = 'hubot'
  env.gh.state.repoSettings.set('acme/widgets', { viewerDefaultMergeMethod: 'SQUASH' })
  await connectGitHub(env.svc, env.gh)

  expect((await env.svc.get('/v1/github/repos/acme/widgets/merge-settings')).body).toMatchObject({ defaultMethod: 'squash' })
})

test("a default method the repo doesn't allow falls back to one it does", async () => {
  env = await bootGitHub()
  env.gh.state.repoSettings.set('acme/widgets', { mergeCommitAllowed: false, squashMergeAllowed: true, viewerDefaultMergeMethod: 'MERGE' })
  expect((await env.svc.get('/v1/github/repos/acme/widgets/merge-settings')).body).toMatchObject({ methods: ['squash', 'rebase'], defaultMethod: 'squash' })
})

test('Update branch sends the head commit it expects', async () => {
  await mirrored({ headRefOid: 'aaa111', mergeStateStatus: 'BEHIND' })
  const res = await env.svc.post(`${PR}/7/update-branch`)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  expect(sent('PUT', '/repos/acme/widgets/pulls/7/update-branch')).toEqual({ expected_head_sha: 'aaa111' })
})

test('Update branch on a head that moved is head_moved', async () => {
  await mirrored({ headRefOid: 'aaa111', mergeStateStatus: 'BEHIND' })
  env.gh.state.details.get('acme/widgets#7')!.headRefOid = 'bbb222'
  const res = await env.svc.post(`${PR}/7/update-branch`)
  expect([res.status, res.body.error]).toEqual([409, 'head_moved'])
  expect((await read()).pull!.headSha).toBe('bbb222')
})

async function linkedWorktree() {
  env = await bootGitHub()
  const { project } = await widgetsProject(env.svc)
  const feature = await createWorktree(env.svc, project, { name: 'feature' })
  env.gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Pull 7', state: 'open', head: feature.branch }])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefName: feature.branch }))
  await env.svc.post('/v1/github/sync')
  await env.svc.get(`${PR}/7`)
  return feature
}

const linkedState = async (worktreeId: string) => ((await env.svc.get('/v1/github/prs')).body as Record<string, PullRequest>)[worktreeId]?.state

test('merge, close and reopen update the link straight away', async () => {
  const feature = await linkedWorktree()
  const events = await env.svc.events()
  await env.svc.post(`${PR}/7/close`)
  expect(await linkedState(feature.id)).toBe('closed')
  const published = await events.next((m) => m.channel === 'github:prs')
  expect((published.payload as Record<string, PullRequest>)[feature.id]!.state).toBe('closed')
  events.close()

  await env.svc.post(`${PR}/7/reopen`)
  expect(await linkedState(feature.id)).toBe('open')
  await env.svc.post(`${PR}/7/merge`, { method: 'merge' })
  expect(await linkedState(feature.id)).toBe('merged')
})

test('a merged own-repo branch can be deleted', async () => {
  await mirrored({ state: 'MERGED', headRefName: 'feature' })
  expect((await env.svc.get(`${PR}/7/branch`)).body).toEqual({ name: 'feature', deletable: true })
  const res = await env.svc.del(`${PR}/7/branch`)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  expect(lastRequest('DELETE', '/repos/acme/widgets/git/refs/heads/feature')).toBeTruthy()
  expect((await env.svc.get(`${PR}/7/branch`)).body).toEqual({ name: 'feature', deletable: false })
})

test("a fork's branch and the default branch are refused, and a repo that deletes on merge isn't offered Delete branch", async () => {
  await mirrored({ state: 'MERGED', headRefName: 'feature', isCrossRepository: true })
  expect((await env.svc.get(`${PR}/7/branch`)).body).toEqual({ name: 'feature', deletable: false })
  expect([(await env.svc.del(`${PR}/7/branch`)).status, lastRequest('DELETE', '/repos/acme/widgets/git/refs/heads/feature')]).toEqual([409, undefined])

  const detail = env.gh.state.details.get('acme/widgets#7')!
  detail.isCrossRepository = false
  detail.headRefName = 'main'
  expect((await env.svc.get(`${PR}/7/branch`)).body).toEqual({ name: 'main', deletable: false })
  expect((await env.svc.del(`${PR}/7/branch`)).body.error).toBe('default_branch')

  detail.headRefName = 'feature'
  env.gh.state.repoSettings.set('acme/widgets', { deleteBranchOnMerge: true })
  expect((await env.svc.get(`${PR}/7/branch`)).body).toEqual({ name: 'feature', deletable: false })
})

test("an open pull's branch isn't deleted", async () => {
  await mirrored({ headRefName: 'feature' })
  expect((await env.svc.get(`${PR}/7/branch`)).body).toEqual({ name: 'feature', deletable: false })
  const res = await env.svc.del(`${PR}/7/branch`)
  expect([res.status, res.body.error]).toEqual([409, 'pull_not_merged'])
})
