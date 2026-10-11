import { afterEach, expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { PullDetail } from '../src/contract.ts'
import { bootGitHub, graphqlCalls, PR } from './support.ts'
import { stubDetail, type StubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

const at = (day: number) => `2026-10-0${day}T00:00:00Z`

function richDetail(extra: Partial<StubDetail> = {}): StubDetail {
  return stubDetail(7, {
    title: 'Add widgets',
    body: 'Adds #3',
    bodyHTML: '<p>Adds <a href="https://github.com/acme/widgets/issues/3">#3</a></p>',
    headRefName: 'feature',
    labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'ui', color: '0e8a16' }, { name: 'a', color: null }, { name: 'b', color: null }, { name: 'c', color: null }],
    reviews: [
      { id: 'R1', author: { login: 'ana' }, state: 'APPROVED', bodyHTML: '', submittedAt: at(1) },
      { id: 'R2', author: { login: 'bo' }, state: 'COMMENTED', bodyHTML: '<p>Hmm</p>', submittedAt: at(2) },
      { id: 'R3', author: { login: 'cy' }, state: 'CHANGES_REQUESTED', bodyHTML: '<p>No</p>', submittedAt: at(3) },
    ],
    reviewRequests: [{ id: 'RR1', requestedReviewer: { login: 'dee' } }, { id: 'RR2', requestedReviewer: { name: 'Team' } }],
    comments: [{ id: 'C1', author: { login: 'ana' }, bodyHTML: '<p>First</p>', createdAt: at(1) }],
    commits: [{ commit: { oid: 'sha1', messageHeadline: 'Start', committedDate: at(1), author: { name: 'Ana', user: { login: 'ana' } } } }],
    reviewThreads: [{
      id: 'T1', isResolved: false, path: 'src/a.ts', line: 4, diffSide: 'RIGHT',
      comments: [1, 2, 3].map((n) => ({ id: `TC${n}`, databaseId: n, author: { login: 'bo' }, bodyHTML: `<p>${n}</p>`, createdAt: at(n) })),
    }],
    checks: [
      { __typename: 'CheckRun', id: 'K1', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://ci/1', checkSuite: { workflowRun: { databaseId: 55 } } },
      { __typename: 'CheckRun', id: 'K2', name: 'lint', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null, checkSuite: null },
      { __typename: 'StatusContext', id: 'K3', context: 'deploy', state: 'SUCCESS', targetUrl: 'https://deploy' },
    ],
    ...extra,
  })
}

const detail = async (query = '') => {
  const res = await env.svc.get(`${PR}/7${query}`)
  return res as { status: number; body: PullDetail & { error?: string } }
}

test('a cold read fetches the pull and answers from the mirror', async () => {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', richDetail())
  const { status, body } = await detail()
  expect(status).toBe(200)
  expect(body.pull).toEqual({
    number: 7, title: 'Add widgets', body: 'Adds #3', bodyHtml: '<p>Adds <a href="https://github.com/acme/widgets/issues/3">#3</a></p>', lastEditedAt: null,
    state: 'open', draft: false,
    author: 'octocat', headSha: 'abc123', headRef: 'feature', baseRef: 'main', updatedAt: Date.parse(at(1)), mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN', reviewDecision: null, autoMergeEnabled: false,
  })
  expect(body.labels.map((l) => l.name)).toEqual(['bug', 'ui', 'a', 'b', 'c'])
  expect(body.reviews.map((r) => [r.author, r.state])).toEqual([['ana', 'APPROVED'], ['bo', 'COMMENTED'], ['cy', 'CHANGES_REQUESTED']])
  expect(body.requestedReviewers).toEqual(['dee'])
  expect(body.commits).toEqual([{ sha: 'sha1', message: 'Start', author: 'Ana', authorLogin: 'ana', committedAt: Date.parse(at(1)) }])
  expect(body.checks).toEqual([
    { name: 'test', status: 'FAILURE', url: 'https://ci/1', runId: 55 },
    { name: 'lint', status: 'IN_PROGRESS', url: null, runId: null },
    { name: 'deploy', status: 'SUCCESS', url: 'https://deploy', runId: null },
  ])
  expect(body.threads).toHaveLength(1)
  expect(body.threads[0]).toMatchObject({ threadId: 'T1', path: 'src/a.ts', line: 4, side: 'RIGHT', resolved: false })
  expect(body.threads[0]!.comments.map((c) => c.databaseId)).toEqual([1, 2, 3])
})

test('every connection is walked to its end, a page at a time', async () => {
  env = await bootGitHub()
  env.gh.state.pageSize = 2
  env.gh.state.details.set('acme/widgets#7', richDetail())
  const { body } = await detail()
  expect(body.labels.map((l) => l.name)).toEqual(['bug', 'ui', 'a', 'b', 'c'])
  expect(body.reviews).toHaveLength(3)
  expect(body.threads[0]!.comments).toHaveLength(3)
  expect(body.checks.map((c) => c.name)).toEqual(['test', 'lint', 'deploy'])
  expect(graphqlCalls(env.gh).length).toBeGreaterThan(1)
})

test('a fresh mirror is served without asking GitHub; a stale one is served, then refreshed behind', async () => {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', richDetail())
  await detail()
  const calls = graphqlCalls(env.gh).length
  env.gh.state.details.get('acme/widgets#7')!.title = 'Renamed'
  env.clock.now += 44_000
  expect((await detail()).body.pull!.title).toBe('Add widgets')
  expect(graphqlCalls(env.gh).length).toBe(calls)

  env.clock.now += 2_000
  const events = await env.svc.events()
  expect((await detail()).body.pull!.title).toBe('Add widgets')
  const synced = await events.next((m) => m.channel === 'github:pr-synced')
  expect(synced.payload).toEqual({ repo: 'acme/widgets', number: 7, headSha: 'abc123' })
  expect((await detail()).body.pull!.title).toBe('Renamed')
  events.close()
})

test('a forced read waits for a fresh fetch', async () => {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', richDetail())
  await detail()
  env.gh.state.details.get('acme/widgets#7')!.title = 'Renamed'
  expect((await detail('?force=1')).body.pull!.title).toBe('Renamed')
})

test('a forced refresh that fails on a later page fails, and leaves the old mirror whole', async () => {
  env = await bootGitHub()
  env.gh.state.pageSize = 2
  env.gh.state.details.set('acme/widgets#7', richDetail())
  const before = (await detail()).body
  const stub = env.gh.state.details.get('acme/widgets#7')!
  stub.title = 'Renamed'
  stub.labels = [{ name: 'only', color: null }]
  env.gh.state.failures.push({ path: '/graphql', status: 502, skip: 1 })
  expect((await detail('?force=1')).status).toBe(502)
  expect((await detail()).body).toEqual(before)

  env.gh.state.graphqlErrors = ['Something broke']
  expect((await detail('?force=1')).body).toMatchObject({ error: 'github_unavailable' })
  expect((await detail()).body).toEqual(before)
})

test('GitHub failures map to the error taxonomy', async () => {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', richDetail())
  const cases: Array<[number, Record<string, string>, number, string]> = [
    [401, {}, 401, 'reauth'],
    [403, { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso' }, 403, 'sso'],
    [403, { 'x-ratelimit-remaining': '0' }, 429, 'rate_limited'],
    [429, { 'retry-after': '30' }, 429, 'rate_limited'],
    [403, {}, 403, 'forbidden'],
    [429, {}, 502, 'github_unavailable'],
    [500, {}, 502, 'github_unavailable'],
  ]
  for (const [status, headers, expected, code] of cases) {
    env.gh.state.failures.push({ path: '/graphql', status, headers })
    const res = await detail()
    expect([res.status, res.body.error]).toEqual([expected, code])
  }
  expect((await env.svc.get(`${PR}/8`)).body.error).toBe('pull_not_found')
})

test('a rate-limited background refresh backs off for a minute', async () => {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', richDetail())
  await detail()
  env.clock.now += 46_000
  env.gh.state.failures.push({ path: '/graphql', status: 429, headers: { 'retry-after': '60' } })
  const before = graphqlCalls(env.gh).length
  await detail()
  await waitFor(async () => graphqlCalls(env.gh).length > before)
  const after = graphqlCalls(env.gh).length

  env.clock.now += 30_000
  await detail()
  await new Promise((r) => setTimeout(r, 100))
  expect(graphqlCalls(env.gh).length).toBe(after)

  env.clock.now += 31_000
  await detail()
  await waitFor(async () => graphqlCalls(env.gh).length > after)
})
