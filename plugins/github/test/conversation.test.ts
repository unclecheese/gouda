import { afterEach, expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { PullDetail } from '../src/contract.ts'
import { bootGitHub, graphqlCalls, PR } from './support.ts'
import { stubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

async function mirrored() {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { comments: [{ id: 'IC_0', author: { login: 'ana' }, bodyHTML: '<p>First</p>', createdAt: '2026-10-01T00:00:00Z' }] }))
  await env.svc.get(`${PR}/7`)
}

const read = async () => (await env.svc.get(`${PR}/7`)).body as PullDetail

test('a comment posts to GitHub as rendered HTML and lands in the mirror after the others', async () => {
  await mirrored()
  const events = await env.svc.events()
  const res = await env.svc.post(`${PR}/7/comments`, { body: 'Looks good' })
  expect(res.body).toEqual({ id: 'IC_2', author: 'octocat', body: '<p>Looks good</p>', createdAt: Date.parse('2026-10-05T00:00:00Z') })
  await events.next((m) => m.channel === 'github:pr-synced')
  events.close()
  const asked = env.gh.state.requests.find((r) => r.method === 'POST' && r.path === '/repos/acme/widgets/issues/7/comments')!
  expect(JSON.parse(asked.body)).toEqual({ body: 'Looks good' })
  expect((await read()).comments.map((c) => c.id)).toEqual(['IC_0', 'IC_2'])
  expect((await env.svc.post(`${PR}/7/comments`, { body: '  ' })).body.error).toBe('empty_body')
})

test('a review posts its verdict, and the next read refreshes the mirror', async () => {
  await mirrored()
  const events = await env.svc.events()
  expect((await env.svc.post(`${PR}/7/reviews`, { event: 'APPROVE', body: '' })).status).toBe(200)
  await events.next((m) => m.channel === 'github:pr-synced')
  const asked = env.gh.state.requests.filter((r) => r.path === '/repos/acme/widgets/pulls/7/reviews').at(-1)!
  expect(JSON.parse(asked.body)).toEqual({ event: 'APPROVE', body: '', commit_id: 'abc123', comments: [] })
  const before = graphqlCalls(env.gh).length
  await read()
  await waitFor(async () => (await read()).reviews.some((r) => r.state === 'APPROVED'))
  expect(graphqlCalls(env.gh).length).toBeGreaterThan(before)
  events.close()
})

test('comment and change-request reviews need a body; unknown verdicts are turned away', async () => {
  await mirrored()
  expect((await env.svc.post(`${PR}/7/reviews`, { event: 'REQUEST_CHANGES', body: ' ' })).body.error).toBe('body_required')
  expect((await env.svc.post(`${PR}/7/reviews`, { event: 'COMMENT' })).body.error).toBe('body_required')
  expect((await env.svc.post(`${PR}/7/reviews`, { event: 'MERGE' })).status).toBe(400)
  expect((await env.svc.post(`${PR}/7/reviews`, { event: 'REQUEST_CHANGES', body: 'Fix it' })).status).toBe(200)
})
