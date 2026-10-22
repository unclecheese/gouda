import { afterEach, expect, test, vi } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { EventBus } from '@gouda/server/events.ts'
import type { ChecksSettled, PrConflicted } from '../src/contract.ts'
import { PullWatcher } from '../src/server/pull-watch.ts'
import type { GitHubPlugin } from '../src/server/plugin.ts'
import { bootGitHub, graphqlCalls, widgetsProject } from './support.ts'
import { stubDetail, type StubContext } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(() => env?.close())

const checkRun = (name: string, conclusion: string | null, status = 'COMPLETED'): StubContext => ({
  __typename: 'CheckRun', id: `K_${name}`, name, status, conclusion, detailsUrl: `https://ci/${name}`, checkSuite: { workflowRun: { databaseId: 55 } },
})

/** acme/widgets' primary worktree on `main`, linked to open pull 7, with checks polled every 20ms while watched. */
async function setup() {
  let github: GitHubPlugin | undefined
  env = await bootGitHub({ github: { checksWatchMs: 20 }, plugins: (handle) => (github = handle, []) })
  env.gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Add widgets', state: 'open', head: 'main' }])
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})
  const events = await env.svc.events()
  return {
    worktree,
    github: github!,
    settled: () => events.received.filter((m) => m.channel === 'github:checks-settled').map((m) => m.payload as ChecksSettled),
    events: events.received,
    setChecks: (checks: StubContext[], sha = 'abc123') =>
      env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefName: 'main', headRefOid: sha, title: 'Add widgets', checks })),
    pollsFor: async (ms: number) => {
      const before = graphqlCalls(env.gh).length
      await new Promise((resolve) => setTimeout(resolve, ms))
      return graphqlCalls(env.gh).length - before
    },
    close: () => events.close(),
  }
}

test('nothing is polled until a worktree is watched, and settled checks are announced red with those that failed', async () => {
  const t = await setup()
  t.setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', null, 'IN_PROGRESS')])
  expect(await t.pollsFor(80)).toBe(0)

  const unwatch = t.github.watchPull(t.worktree.id)
  expect(await t.pollsFor(80)).toBeGreaterThan(0)
  expect(t.settled()).toEqual([])

  t.setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE'), checkRun('docs', 'SKIPPED')])
  await waitFor(async () => t.settled().length > 0)
  expect(t.settled()).toEqual([{
    worktreeId: t.worktree.id,
    pr: { number: 7, title: 'Add widgets', url: 'https://github.com/acme/widgets/pull/7', base: 'main', head: 'main', headSha: 'abc123', author: 'octocat', draft: false, labels: [] },
    headSha: 'abc123',
    state: 'red',
    failing: [{ name: 'test', status: 'FAILURE', url: 'https://ci/test' }],
  }])
  unwatch()
  t.close()
})

test('a head commit is announced once per verdict, and a new head commit again', async () => {
  const t = await setup()
  t.setChecks([checkRun('test', 'FAILURE')])
  const unwatch = t.github.watchPull(t.worktree.id)
  await waitFor(async () => t.settled().length === 1)
  await t.pollsFor(80)
  expect(t.settled()).toHaveLength(1)

  t.setChecks([checkRun('test', 'SUCCESS')])
  await waitFor(async () => t.settled().length === 2)
  expect(t.settled()[1]).toMatchObject({ headSha: 'abc123', state: 'green', failing: [] })

  t.setChecks([checkRun('test', 'FAILURE')], 'def456')
  await waitFor(async () => t.settled().length === 3)
  expect(t.settled()[2]).toMatchObject({ headSha: 'def456', state: 'red', pr: { headSha: 'def456' } })
  unwatch()
  t.close()
})

test('a pull request that conflicts with its base is announced once for each head commit', async () => {
  const t = await setup()
  const detail = (sha: string, mergeable: string) =>
    env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefName: 'main', headRefOid: sha, title: 'Add widgets', checks: [checkRun('test', null, 'QUEUED')], mergeable }))
  const conflicted = () => t.events.filter((m) => m.channel === 'github:pr-conflicted').map((m) => m.payload as PrConflicted)
  detail('abc123', 'MERGEABLE')
  const unwatch = t.github.watchPull(t.worktree.id)
  await t.pollsFor(80)
  expect(conflicted()).toEqual([])

  detail('abc123', 'CONFLICTING')
  await waitFor(async () => conflicted().length > 0)
  await t.pollsFor(80)
  expect(conflicted()).toEqual([{ worktreeId: t.worktree.id, pr: expect.objectContaining({ number: 7, base: 'main', headSha: 'abc123' }), headSha: 'abc123' }])
  expect(t.settled()).toEqual([])

  detail('def456', 'CONFLICTING')
  await waitFor(async () => conflicted().length === 2)
  expect(conflicted()[1]).toMatchObject({ headSha: 'def456' })
  unwatch()
  t.close()
})

test('polling goes on while anything still watches the worktree, and stops when nothing does', async () => {
  const t = await setup()
  t.setChecks([checkRun('test', null, 'QUEUED')])
  const first = t.github.watchPull(t.worktree.id)
  const second = t.github.watchPull(t.worktree.id)
  first()
  first()
  expect(await t.pollsFor(80)).toBeGreaterThan(0)

  second()
  await t.pollsFor(40)
  expect(await t.pollsFor(80)).toBe(0)
  t.close()
})

test('a worktree without a pull request is watched without announcing anything', async () => {
  const t = await setup()
  env.gh.state.pulls.set('acme/widgets', [])
  await env.svc.post('/v1/github/sync', {})
  t.setChecks([checkRun('test', 'FAILURE')])
  const unwatch = t.github.watchPull(t.worktree.id)
  await t.pollsFor(80)
  expect(t.settled()).toEqual([])
  unwatch()
  t.close()
})

test('a verdict already announced isn’t announced again when the worktree is watched again', async () => {
  const t = await setup()
  t.setChecks([checkRun('test', 'FAILURE')])
  const unwatch = t.github.watchPull(t.worktree.id)
  await waitFor(async () => t.settled().length === 1)
  unwatch()

  const again = t.github.watchPull(t.worktree.id)
  expect(await t.pollsFor(80)).toBeGreaterThan(0)
  expect(t.settled()).toHaveLength(1)
  again()
  t.close()
})

test('each poll tells those listening first, and starting twice, or again after stopping, polls on one timer', async () => {
  vi.useFakeTimers()
  try {
    const reads: string[] = []
    const ticks: number[] = []
    const watch = new PullWatcher({ intervalMs: 10, read: async (worktreeId) => (reads.push(worktreeId), null) })
    const events = { publish: () => {} } as unknown as EventBus
    watch.onPoll(() => ticks.push(reads.length))
    watch.start(events)
    watch.start(events)
    await watch.stop()
    watch.start(events)
    watch.watch('w1')
    reads.length = 0
    ticks.length = 0

    await vi.advanceTimersByTimeAsync(50)

    expect(reads).toHaveLength(5)
    expect(ticks).toEqual([0, 1, 2, 3, 4])
  } finally {
    vi.useRealTimers()
  }
})
