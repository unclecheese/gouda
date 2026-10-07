import { afterEach, expect, test } from 'vitest'
import type { PullDetail } from '../src/contract.ts'
import { bootGitHub, graphqlCalls, PR } from './support.ts'
import { stubDetail, type StubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

const thread: StubDetail['reviewThreads'][number] = {
  id: 'T_1', isResolved: false, path: 'src/a.ts', line: 4, diffSide: 'RIGHT',
  comments: [{ id: 'TC_1', databaseId: 101, author: { login: 'bo' }, bodyHTML: '<p>Rename</p>', createdAt: '2026-10-02T00:00:00Z' }],
}

async function mirrored(extra: Partial<StubDetail> = {}) {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefOid: 'head999', reviewThreads: [thread], ...extra }))
  await env.svc.get(`${PR}/7`)
}

const read = async () => (await env.svc.get(`${PR}/7?force=1`)).body as PullDetail

async function synced(action: () => Promise<{ status: number; body: unknown }>) {
  const events = await env.svc.events()
  const res = await action()
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  await events.next((m) => m.channel === 'github:pr-synced')
  events.close()
  return res
}

test('a line comment goes on the mirrored head commit', async () => {
  await mirrored()
  await synced(() => env.svc.post(`${PR}/7/review-comments`, { body: 'Why?', path: 'src/b.ts', line: 9, side: 'LEFT' }))
  const asked = env.gh.state.requests.filter((r) => r.method === 'POST' && r.path === '/repos/acme/widgets/pulls/7/comments').at(-1)!
  expect(JSON.parse(asked.body)).toEqual({ body: 'Why?', commit_id: 'head999', path: 'src/b.ts', line: 9, side: 'LEFT' })
  expect((await read()).threads.map((t) => [t.path, t.line, t.side])).toEqual([['src/a.ts', 4, 'RIGHT'], ['src/b.ts', 9, 'LEFT']])
})

test('an outdated thread has no line, so it is never drawn against the wrong code', async () => {
  await mirrored({ reviewThreads: [{ ...thread, line: null, originalLine: 4 }] })
  expect((await read()).threads.map((t) => [t.path, t.line])).toEqual([['src/a.ts', null]])
})

test("a line comment needs the head commit; without one the pull hasn't finished loading", async () => {
  await mirrored({ headRefOid: null })
  const res = await env.svc.post(`${PR}/7/review-comments`, { body: 'Why?', path: 'src/b.ts', line: 9, side: 'RIGHT' })
  expect([res.status, res.body.error]).toEqual([409, 'head_sha_unknown'])
  expect((await env.svc.post(`${PR}/7/review-comments`, { body: 'Why?', path: 'src/b.ts', line: 0, side: 'RIGHT' })).status).toBe(400)
})

test('a reply goes to the thread by its first comment', async () => {
  await mirrored()
  await synced(() => env.svc.post(`${PR}/7/review-comments/101/replies`, { body: 'Done' }))
  expect(env.gh.state.requests.filter((r) => r.method === 'POST').at(-1)).toMatchObject({ path: '/repos/acme/widgets/pulls/7/comments/101/replies', body: JSON.stringify({ body: 'Done' }) })
  expect((await read()).threads[0]!.comments.map((c) => c.author)).toEqual(['bo', 'octocat'])
  expect((await env.svc.post(`${PR}/7/review-comments/101/replies`, { body: '' })).body.error).toBe('empty_body')
})

test('threads resolve and unresolve through GraphQL, and the mirror follows at once', async () => {
  await mirrored()
  await synced(() => env.svc.post(`${PR}/7/threads/T_1/resolve`, { resolved: true }))
  const call = JSON.parse(graphqlCalls(env.gh).at(-1)!.body)
  expect(call.query).toContain('resolveReviewThread')
  expect(call.variables).toEqual({ id: 'T_1' })
  env.gh.state.graphqlErrors = ['down']
  expect(((await env.svc.get(`${PR}/7?force=1`)).body as PullDetail).threads[0]!.resolved).toBe(true)
  env.gh.state.graphqlErrors = null
  await synced(() => env.svc.post(`${PR}/7/threads/T_1/resolve`, { resolved: false }))
  expect(JSON.parse(graphqlCalls(env.gh).at(-1)!.body).query).toContain('unresolveReviewThread')
  expect((await read()).threads[0]!.resolved).toBe(false)
})
