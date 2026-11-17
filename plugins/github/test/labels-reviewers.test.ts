import { afterEach, expect, test } from 'vitest'
import type { PullDetail } from '../src/contract.ts'
import { bootGitHub, PR } from './support.ts'
import { stubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

const REPO = '/v1/github/repos/acme/widgets'

async function mirrored() {
  env = await bootGitHub()
  env.gh.state.labels.set('acme/widgets', [{ name: 'ui', color: '0e8a16' }, { name: 'bug', color: 'd73a4a' }])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { labels: [{ name: 'bug', color: 'd73a4a' }], reviewRequests: [{ id: 'RR1', requestedReviewer: { login: 'ana' } }] }))
  await env.svc.get(`${PR}/7`)
}

const read = async () => (await env.svc.get(`${PR}/7`)).body as PullDetail

async function synced(action: () => Promise<{ status: number; body: unknown }>) {
  const events = await env.svc.events()
  const res = await action()
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  await events.next((m) => m.channel === 'github:pr-synced')
  events.close()
  return res
}

test("the repo's labels come sorted by name, and its mentionable users by login", async () => {
  await mirrored()
  expect((await env.svc.get(`${REPO}/labels`)).body).toEqual([{ name: 'bug', color: 'd73a4a' }, { name: 'ui', color: '0e8a16' }])
  env.gh.state.mentionable.set('acme/widgets', ['zed', 'ana', 'bo'])
  expect((await env.svc.get(`${REPO}/mentionable`)).body).toEqual(['ana', 'bo', 'zed'])
})

test('people to mention are found by login or name, with their names, a few at a time', async () => {
  await mirrored()
  env.gh.state.mentionable.set('acme/widgets', ['zed', 'ana', 'bo', 'felipesk'])
  env.gh.state.names.set('felipesk', 'Felipe').set('ana', 'Ana Lima')
  expect((await env.svc.get(`${REPO}/mentions?q=fel`)).body).toEqual([{ login: 'felipesk', name: 'Felipe' }])
  expect((await env.svc.get(`${REPO}/mentions?q=lima`)).body).toEqual([{ login: 'ana', name: 'Ana Lima' }])
  expect((await env.svc.get(`${REPO}/mentions`)).body).toEqual([
    { login: 'zed', name: null }, { login: 'ana', name: 'Ana Lima' }, { login: 'bo', name: null }, { login: 'felipesk', name: 'Felipe' },
  ])
})

test("labels are added and removed, and the mirror takes GitHub's answer", async () => {
  await mirrored()
  const added = await synced(() => env.svc.post(`${PR}/7/labels`, { name: 'ui' }))
  expect(added.body).toEqual([{ name: 'bug', color: 'd73a4a' }, { name: 'ui', color: '0e8a16' }])
  expect(JSON.parse(env.gh.state.requests.at(-1)!.body)).toEqual({ labels: ['ui'] })
  expect((await read()).labels.map((l) => l.name)).toEqual(['bug', 'ui'])

  await synced(() => env.svc.del(`${PR}/7/labels/bug`))
  expect(env.gh.state.requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/repos/acme/widgets/issues/7/labels/bug' })
  expect((await read()).labels).toEqual([{ name: 'ui', color: '0e8a16' }])
  expect((await env.svc.post(`${PR}/7/labels`, { name: ' ' })).status).toBe(400)
})

test('reviewers are requested and removed', async () => {
  await mirrored()
  const requested = await synced(() => env.svc.post(`${PR}/7/requested-reviewers`, { login: 'bo' }))
  expect(requested.body).toEqual({ reviewers: ['ana', 'bo'], teams: [] })
  expect(JSON.parse(env.gh.state.requests.at(-1)!.body)).toEqual({ reviewers: ['bo'] })
  expect((await read()).requestedReviewers).toEqual(['ana', 'bo'])

  await synced(() => env.svc.del(`${PR}/7/requested-reviewers/ana`))
  expect(env.gh.state.requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/repos/acme/widgets/pulls/7/requested_reviewers', body: JSON.stringify({ reviewers: ['ana'] }) })
  expect((await read()).requestedReviewers).toEqual(['bo'])
})
