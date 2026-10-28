import { afterEach, expect, test } from 'vitest'
import type { PullView } from '../src/contract.ts'
import { bootGitHub } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

const views = async () => (await env.svc.get('/v1/github/views')).body as PullView[]

test('the PR list starts with views for yours, reviews asked of you, mentions, and ones needing a review', async () => {
  env = await bootGitHub()
  expect(await views()).toEqual([
    { id: 'mine', name: 'Mine', query: 'author:@me' },
    { id: 'review-requested', name: 'Review requested', query: 'review-requested:@me' },
    { id: 'mentioned', name: 'Mentioned', query: 'mentions:@me' },
    { id: 'needs-review', name: 'Needs a review', query: 'no:assignee draft:false review:none' },
  ])
})

test('saving the views replaces them in order, names a new one, and tells the renderer', async () => {
  env = await bootGitHub()
  const events = await env.svc.events()
  const [, , , needsReview] = await views()

  const res = await env.svc.put('/v1/github/views', [needsReview, { name: '  Product PRs ', query: 'label:"Product PR"   draft:false' }])

  expect(res.status).toBe(200)
  const saved = res.body as PullView[]
  expect(saved).toEqual([needsReview, { id: expect.any(String), name: 'Product PRs', query: 'label:"Product PR" draft:false' }])
  expect(await views()).toEqual(saved)
  expect((await events.next((m) => m.channel === 'github:views')).payload).toEqual(saved)
  events.close()
})

test('a view without a name, with terms too long for GitHub, or sharing an id is refused', async () => {
  env = await bootGitHub()
  for (const body of [{}, [{ name: ' ', query: '' }], [{ name: 'Long', query: 'a'.repeat(257) }], [{ id: 'x', name: 'A', query: '' }, { id: 'x', name: 'B', query: '' }], [{ id: 'no spaces', name: 'A', query: '' }]]) {
    expect((await env.svc.put('/v1/github/views', body)).status).toBe(400)
  }
  expect(await views()).toHaveLength(4)
})
