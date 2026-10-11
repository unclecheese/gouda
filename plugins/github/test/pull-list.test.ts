import { afterEach, expect, test } from 'vitest'
import type { PullRequest } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { ListedPull, PullListPage } from '../src/contract.ts'
import { bootGitHub, graphqlCalls, widgetsProject } from './support.ts'
import type { StubPull } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

async function setup(pulls: StubPull[]) {
  env = await bootGitHub()
  env.gh.state.pulls.set('acme/widgets', pulls)
  const { project } = await widgetsProject(env.svc)
  const list = async (query = 'state=open&filter=all') => {
    const res = await env.svc.get(`/v1/projects/${project.id}/pulls?${query}`)
    expect(res.status).toBe(200)
    return res.body as PullListPage
  }
  const numbers = async (query?: string) => (await list(query)).pulls.map((p) => p.number)
  return { project, list, numbers }
}

const listQueries = () => graphqlCalls(env.gh).filter((r) => r.body.includes('query PullList'))
const searches = () => graphqlCalls(env.gh).filter((r) => r.body.includes('query PullSearch')).map((r) => JSON.parse(r.body).variables.q as string)

test('open pull requests come from one GraphQL query, mirrored and served until stale', async () => {
  const t = await setup([
    { number: 7, title: 'Add widgets', state: 'open', head: 'feature', author: 'ana', reviewDecision: 'APPROVED', checks: 'SUCCESS', updated_at: '2026-10-02T00:00:00Z', reviewRequests: [{ login: 'bo' }, { team: 'core' }] },
    { number: 8, title: 'Draft', state: 'open', draft: true, head: 'draft' },
    { number: 6, title: 'Done', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: 'done' },
  ])
  const page = await t.list()
  expect(page.more).toBe(false)
  expect(page.pulls).toEqual([
    {
      number: 7, title: 'Add widgets', url: 'https://github.com/acme/widgets/pull/7', state: 'open', draft: false, author: 'ana', headRef: 'feature', baseRef: 'main',
      fork: false, updatedAt: Date.parse('2026-10-02T00:00:00Z'), reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', checks: 'SUCCESS',
      reviewRequests: ['bo'], teamReviewRequests: ['core'], stackedOn: null, worktreeId: null,
    } satisfies ListedPull,
    expect.objectContaining({ number: 8, draft: true, checks: null }),
  ])
  expect(listQueries()).toHaveLength(1)

  env.gh.state.pulls.get('acme/widgets')!.push({ number: 9, title: 'New', state: 'open', head: 'new' })
  expect(await t.numbers()).toEqual([7, 8])
  expect(listQueries()).toHaveLength(1)

  const events = await env.svc.events()
  env.clock.now += 46_000
  expect(await t.numbers()).toEqual([7, 8])
  expect((await events.next((m) => m.channel === 'github:pulls')).payload).toEqual({ repo: 'acme/widgets' })
  expect(await t.numbers()).toEqual([7, 8, 9])
  events.close()
})

test('sync refreshes the mirror and links worktrees from the same query, with no REST list', async () => {
  const t = await setup([])
  const feature = await createWorktree(env.svc, t.project, { name: 'feature' })
  const merged = await createWorktree(env.svc, t.project, { name: 'merged' })
  env.gh.state.pulls.set('acme/widgets', [
    { number: 7, title: 'Feature', state: 'open', head: feature.branch },
    { number: 6, title: 'Merged', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: merged.branch },
  ])
  await env.svc.post('/v1/github/sync', {})
  const prs = (await env.svc.get('/v1/github/prs')).body as Record<string, PullRequest>
  expect(prs[feature.id]).toMatchObject({ number: 7, state: 'open' })
  expect(prs[merged.id]).toMatchObject({ number: 6, state: 'merged' })
  expect(env.gh.state.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/repos/acme/widgets/pulls?'))).toEqual([])

  const calls = listQueries().length
  const page = await t.list()
  expect(listQueries()).toHaveLength(calls)
  expect(page.pulls).toEqual([expect.objectContaining({ number: 7, worktreeId: feature.id })])
})
