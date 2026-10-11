import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { PendingComment, PullDetail } from '../src/contract.ts'
import { bootGitHub, connectGitHub, PR } from './support.ts'
import { stubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
const dirs: string[] = []
afterEach(async () => {
  await env?.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function mirrored(options: Parameters<typeof bootGitHub>[0] = {}) {
  env = await bootGitHub(options)
  if (!env.gh.state.details.has('acme/widgets#7')) env.gh.state.details.set('acme/widgets#7', stubDetail(7, { author: { login: 'ana' }, headRefOid: 'def456' }))
  await env.svc.get(`${PR}/7`)
}

const pending = async () => (await env.svc.get(`${PR}/7/pending-comments`)).body as PendingComment[]
const add = (comment: Record<string, unknown>) => env.svc.post(`${PR}/7/pending-comments`, comment)
const reviewPosts = () => env.gh.state.requests.filter((r) => r.method === 'POST' && r.path === '/repos/acme/widgets/pulls/7/reviews')

test('pending comments are added, listed in the order they were made, and discarded', async () => {
  await mirrored()
  expect(await pending()).toEqual([])
  const first = await add({ path: 'src/a.ts', line: 4, side: 'LEFT', body: ' Why remove this? ' })
  expect(first.status).toBe(200)
  expect(first.body).toEqual({ id: expect.any(Number), path: 'src/a.ts', line: 4, side: 'LEFT', startLine: null, startSide: null, body: 'Why remove this?', createdAt: expect.any(Number) })
  env.clock.now += 1_000
  await add({ path: 'src/b.ts', line: 12, side: 'RIGHT', startLine: 10, startSide: 'RIGHT', body: 'These three lines' })
  expect((await pending()).map((c) => [c.path, c.startLine, c.line])).toEqual([['src/a.ts', null, 4], ['src/b.ts', 10, 12]])

  expect((await env.svc.del(`${PR}/7/pending-comments/${first.body.id}`)).status).toBe(200)
  expect((await pending()).map((c) => c.path)).toEqual(['src/b.ts'])
  expect((await env.svc.del(`${PR}/7/pending-comments/nope`)).status).toBe(400)
  expect(env.gh.state.requests.some((r) => r.path.includes('/reviews') || r.path.includes('/comments'))).toBe(false)
})

test("a pending comment needs a path, a line, a side and something to say", async () => {
  await mirrored()
  expect((await add({ path: 'src/a.ts', line: 4, side: 'RIGHT', body: '  ' })).body.error).toBe('empty_body')
  expect((await add({ path: '', line: 4, side: 'RIGHT', body: 'x' })).status).toBe(400)
  expect((await add({ path: 'src/a.ts', line: 0, side: 'RIGHT', body: 'x' })).status).toBe(400)
  expect((await add({ path: 'src/a.ts', line: 4, side: 'UP', body: 'x' })).status).toBe(400)
  expect((await add({ path: 'src/a.ts', line: 4, side: 'RIGHT', startLine: 6, body: 'x' })).status).toBe(400)
  expect(await pending()).toEqual([])
})

test('pending comments outlive a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gouda-pending-'))
  dirs.push(dataDir)
  await mirrored({ dataDir })
  await add({ path: 'src/a.ts', line: 4, side: 'RIGHT', body: 'Keep me' })
  const stub = env.gh
  await env.svc.close()
  env = await bootGitHub({ dataDir, stub })
  expect((await pending()).map((c) => c.body)).toEqual(['Keep me'])
})

test('pending comments belong to the account that wrote them', async () => {
  await mirrored()
  await add({ path: 'src/a.ts', line: 4, side: 'RIGHT', body: 'Mine' })
  env.gh.state.login = 'bo'
  await connectGitHub(env.svc, env.gh)
  expect(await pending()).toEqual([])
  env.gh.state.login = 'octocat'
  await connectGitHub(env.svc, env.gh)
  expect((await pending()).map((c) => c.body)).toEqual(['Mine'])
})

test('submitting posts the verdict and every pending comment as one review at the head commit, then clears them', async () => {
  await mirrored()
  await add({ path: 'src/a.ts', line: 4, side: 'LEFT', body: 'Why remove this?' })
  await add({ path: 'src/b.ts', line: 12, side: 'RIGHT', startLine: 10, startSide: 'RIGHT', body: 'These three lines' })
  const events = await env.svc.events()
  const res = await env.svc.post(`${PR}/7/reviews`, { event: 'REQUEST_CHANGES', body: 'A couple of things' })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  await events.next((m) => m.channel === 'github:pr-synced')
  events.close()

  expect(reviewPosts()).toHaveLength(1)
  expect(JSON.parse(reviewPosts()[0]!.body)).toEqual({
    event: 'REQUEST_CHANGES',
    body: 'A couple of things',
    commit_id: 'def456',
    comments: [
      { path: 'src/a.ts', line: 4, side: 'LEFT', body: 'Why remove this?' },
      { path: 'src/b.ts', line: 12, side: 'RIGHT', start_line: 10, start_side: 'RIGHT', body: 'These three lines' },
    ],
  })
  expect(await pending()).toEqual([])
  const detail = (await env.svc.get(`${PR}/7?force=1`)).body as PullDetail
  expect(detail.reviews.map((r) => r.state)).toEqual(['CHANGES_REQUESTED'])
  expect(detail.threads.map((t) => [t.path, t.line])).toEqual([['src/a.ts', 4], ['src/b.ts', 12]])
})

test('pending comments are enough for a Comment review without a body, but not for nothing at all', async () => {
  await mirrored()
  expect((await env.svc.post(`${PR}/7/reviews`, { event: 'COMMENT', body: '' })).body.error).toBe('body_required')
  await add({ path: 'src/a.ts', line: 4, side: 'RIGHT', body: 'Nit' })
  expect((await env.svc.post(`${PR}/7/reviews`, { event: 'COMMENT', body: '' })).status).toBe(200)
  expect(JSON.parse(reviewPosts().at(-1)!.body)).toMatchObject({ event: 'COMMENT', body: '', comments: [{ path: 'src/a.ts', body: 'Nit' }] })
})

test("GitHub's own-pull and existing-pending-review refusals come back as clear messages, and the pending comments stay", async () => {
  await mirrored()
  await add({ path: 'src/a.ts', line: 4, side: 'RIGHT', body: 'Nit' })
  const refuse = (reason: string) => env.gh.state.failures.push({ path: '/repos/acme/widgets/pulls/7/reviews', status: 422, body: { message: 'Unprocessable Entity', errors: [reason] } })

  refuse('Can not approve your own pull request')
  const own = await env.svc.post(`${PR}/7/reviews`, { event: 'APPROVE', body: '' })
  expect([own.status, own.body.error]).toEqual([422, 'own_pull'])
  expect(own.body.message).toBe("GitHub doesn't let you approve or request changes on your own pull request. Leave a Comment review instead.")

  refuse('User can only have one pending review per pull request')
  const held = await env.svc.post(`${PR}/7/reviews`, { event: 'COMMENT', body: 'x' })
  expect([held.status, held.body.error]).toEqual([422, 'pending_review_exists'])
  expect(held.body.message).toBe('You already have a pending review on this pull request on github.com. Submit or discard it there first.')

  refuse('Pull request review thread line must be part of the diff')
  const other = await env.svc.post(`${PR}/7/reviews`, { event: 'COMMENT', body: 'x' })
  expect([other.status, other.body.error, other.body.message]).toEqual([422, 'review_rejected', 'Pull request review thread line must be part of the diff'])

  expect((await pending()).map((c) => c.body)).toEqual(['Nit'])
})

test("the org's teams come sorted by name, and a user's repo has none", async () => {
  await mirrored()
  env.gh.state.teams.set('acme', [{ slug: 'web', name: 'Web' }, { slug: 'core-api', name: 'Core API' }])
  expect((await env.svc.get('/v1/github/repos/acme/widgets/teams')).body).toEqual([{ slug: 'core-api', name: 'Core API' }, { slug: 'web', name: 'Web' }])
  expect((await env.svc.get('/v1/github/repos/octocat/hello/teams')).body).toEqual([])
})

test('teams are requested and removed as reviewers, and team requests are kept in the mirror', async () => {
  env = await bootGitHub()
  env.gh.state.teams.set('acme', [{ slug: 'web', name: 'Web' }, { slug: 'core-api', name: 'Core API' }])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, {
    reviewRequests: [{ id: 'RR1', requestedReviewer: { login: 'ana' } }, { id: 'RR2', requestedReviewer: { name: 'Web', slug: 'web' } }],
  }))
  const read = async () => (await env.svc.get(`${PR}/7`)).body as PullDetail
  expect((await read()).requestedTeams).toEqual([{ slug: 'web', name: 'Web' }])
  expect((await read()).requestedReviewers).toEqual(['ana'])

  const requested = await env.svc.post(`${PR}/7/requested-teams`, { slug: 'core-api' })
  expect(requested.status, JSON.stringify(requested.body)).toBe(200)
  expect(JSON.parse(env.gh.state.requests.at(-1)!.body)).toEqual({ team_reviewers: ['core-api'] })
  expect(requested.body).toEqual({ reviewers: ['ana'], teams: [{ slug: 'web', name: 'Web' }, { slug: 'core-api', name: 'Core API' }] })
  expect((await read()).requestedTeams.map((t) => t.slug)).toEqual(['web', 'core-api'])

  await env.svc.del(`${PR}/7/requested-teams/web`)
  expect(env.gh.state.requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/repos/acme/widgets/pulls/7/requested_reviewers', body: JSON.stringify({ team_reviewers: ['web'] }) })
  expect((await read()).requestedTeams.map((t) => t.slug)).toEqual(['core-api'])

  env.clock.now += 60_000
  expect((await env.svc.get(`${PR}/7?force=1`)).body.requestedTeams).toEqual([{ slug: 'core-api', name: 'Core API' }])
})
