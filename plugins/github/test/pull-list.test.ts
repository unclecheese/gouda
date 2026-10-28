import { afterEach, expect, test } from 'vitest'
import type { PullRequest } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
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

const listQueries = () => graphqlCalls(env.gh).filter((r) => r.body.includes('query OpenPulls'))
const searches = () => graphqlCalls(env.gh).filter((r) => r.body.includes('query PullSearch')).map((r) => JSON.parse(r.body).variables.q as string)

test('open pull requests come from GraphQL, mirrored and served until stale', async () => {
  const t = await setup([
    { number: 7, title: 'Add widgets', state: 'open', head: 'feature', author: 'ana', assignees: ['cy', 'di'], reviewDecision: 'APPROVED', checks: 'SUCCESS', updated_at: '2026-10-02T00:00:00Z', reviewRequests: [{ login: 'bo' }, { team: 'core' }] },
    { number: 8, title: 'Draft', state: 'open', draft: true, head: 'draft' },
    { number: 6, title: 'Done', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: 'done' },
  ])
  const page = await t.list()
  expect(page.more).toBe(false)
  expect(page.stale).toBeNull()
  expect(page.pulls).toEqual([
    {
      number: 7, title: 'Add widgets', url: 'https://github.com/acme/widgets/pull/7', state: 'open', draft: false, author: 'ana', assignees: ['cy', 'di'], headRef: 'feature', baseRef: 'main',
      fork: false, updatedAt: Date.parse('2026-10-02T00:00:00Z'), reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', checks: 'SUCCESS',
      reviewRequests: ['bo'], teamReviewRequests: ['core'], stackedOn: null, worktreeId: null,
    } satisfies ListedPull,
    expect.objectContaining({ number: 8, draft: true, checks: null, assignees: [] }),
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

test('mine, others and user review requests filter the mirror; team requests and mentions come from search', async () => {
  const t = await setup([
    { number: 1, title: 'Mine', state: 'open', head: 'a' },
    { number: 2, title: 'Asks me', state: 'open', head: 'b', author: 'ana', reviewRequests: [{ login: 'octocat' }] },
    { number: 3, title: 'Asks my team', state: 'open', head: 'c', author: 'ana', reviewRequests: [{ team: 'core' }] },
    { number: 4, title: 'Mentions me', state: 'open', head: 'd', author: 'bo', mentions: ['octocat'] },
    { number: 5, title: 'Asks another team', state: 'open', head: 'e', author: 'bo', reviewRequests: [{ team: 'web' }] },
  ])
  env.gh.state.myTeams.add('core')
  expect(await t.numbers()).toEqual([1, 2, 3, 4, 5])
  expect(await t.numbers('state=open&filter=mine')).toEqual([1])
  expect(await t.numbers('state=open&filter=others')).toEqual([2, 3, 4, 5])
  expect(searches()).toEqual([])
  expect(listQueries()).toHaveLength(1)

  expect(await t.numbers('state=open&filter=review')).toEqual([2, 3])
  expect(searches()).toEqual(['repo:acme/widgets is:pr is:open review-requested:@me'])
  expect(await t.numbers('state=open&filter=mentioned')).toEqual([4])
  expect(searches().at(-1)).toBe('repo:acme/widgets is:pr is:open mentions:@me')
})

test('a pull based on another open pull’s head branch is stacked on it', async () => {
  const t = await setup([
    { number: 1, title: 'Base', state: 'open', head: 'one' },
    { number: 2, title: 'On top', state: 'open', head: 'two', base: 'one' },
    { number: 3, title: 'From a fork', state: 'open', head: 'three', headRepo: 'stranger/widgets' },
    { number: 4, title: 'On the fork’s branch', state: 'open', head: 'four', base: 'three' },
    { number: 5, title: 'Merged on top', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: 'five', base: 'two' },
  ])
  const stacked = (page: PullListPage) => page.pulls.map((p) => [p.number, p.stackedOn])
  expect(stacked(await t.list())).toEqual([[1, null], [2, 1], [3, null], [4, null]])
  expect((await t.list()).pulls.find((p) => p.number === 3)!.fork).toBe(true)
  expect(stacked(await t.list('state=merged'))).toEqual([[5, 2]])
})

test('closed and merged pull requests load page by page, unmirrored, and filters search them', async () => {
  const closed = Array.from({ length: 30 }, (_, i): StubPull => ({ number: 100 + i, title: `Closed ${i}`, state: 'closed', head: `c${i}` }))
  const merged = Array.from({ length: 27 }, (_, i): StubPull => ({ number: 200 + i, title: `Merged ${i}`, state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: `m${i}`, author: i % 2 ? 'ana' : 'octocat' }))
  const t = await setup([{ number: 1, title: 'Open', state: 'open', head: 'open' }, ...closed, ...merged])

  const first = await t.list('state=closed')
  expect(first.pulls.map((p) => p.number)).toEqual(closed.slice(0, 25).map((p) => p.number))
  expect(first.pulls.every((p) => p.state === 'closed')).toBe(true)
  expect(first.more).toBe(true)
  const second = await t.list('state=closed&page=2')
  expect(second.pulls.map((p) => p.number)).toEqual(closed.slice(25).map((p) => p.number))
  expect(second.more).toBe(false)

  const pages = () => graphqlCalls(env.gh).filter((r) => r.body.includes('query PullPage')).length
  const before = pages()
  expect((await t.list('state=merged&page=2')).pulls.map((p) => p.number)).toEqual([225, 226])
  expect(pages() - before).toBe(2)
  expect((await t.list('state=merged&page=2')).pulls).toHaveLength(2)
  expect(pages() - before).toBe(3)

  const mine = await t.list('state=merged&filter=mine')
  expect(mine.pulls.map((p) => p.number)).toEqual(merged.filter((p) => p.author === 'octocat').map((p) => p.number))
  expect(mine.more).toBe(false)
  expect(searches()).toEqual(['repo:acme/widgets is:pr is:merged author:@me'])
  expect((await t.list('state=closed&filter=review')).pulls).toEqual([])
  expect(searches().at(-1)).toBe('repo:acme/widgets is:pr is:closed is:unmerged review-requested:@me')
})

test('past the hundred open pull requests the mirror holds, Load more pages through the rest, mine searched for', async () => {
  const open = Array.from({ length: 128 }, (_, i): StubPull => ({ number: 1000 + i, title: `Open ${i}`, state: 'open', head: `o${i}`, author: i % 2 ? 'ana' : 'octocat' }))
  const t = await setup(open)

  const first = await t.list()
  expect(first.pulls.map((p) => p.number)).toEqual(open.slice(0, 100).map((p) => p.number))
  expect(first.more).toBe(true)
  expect(listQueries().map((r) => JSON.parse(r.body).variables.first)).toEqual([25, 25, 25, 25])
  const second = await t.list('state=open&filter=all&page=2')
  expect(second.pulls.map((p) => p.number)).toEqual(open.slice(100, 125).map((p) => p.number))
  expect(second.more).toBe(true)
  const third = await t.list('state=open&filter=all&page=3')
  expect(third.pulls.map((p) => p.number)).toEqual(open.slice(125).map((p) => p.number))
  expect(third.more).toBe(false)

  const mine = open.filter((p) => p.author === 'octocat').map((p) => p.number)
  const minePage = await t.list('state=open&filter=mine')
  expect(minePage.pulls.map((p) => p.number)).toEqual(mine.slice(0, 25))
  expect(minePage.more).toBe(true)
  expect(searches().at(-1)).toBe('repo:acme/widgets is:pr is:open author:@me')
})

test('a list GitHub can’t refresh stays up, saying when it was last read and why, until a refresh works', async () => {
  const t = await setup([{ number: 7, title: 'Add widgets', state: 'open', head: 'feature' }])
  expect(await t.numbers()).toEqual([7])
  const read = env.clock.now
  env.gh.state.pulls.get('acme/widgets')!.push({ number: 9, title: 'New', state: 'open', head: 'new' })
  env.gh.state.failingLists.add('acme/widgets')
  const events = await env.svc.events()

  env.clock.now += 46_000
  await t.list()
  await events.next((m) => m.channel === 'github:pulls')
  const stale = await t.list()
  expect(stale.pulls.map((p) => p.number)).toEqual([7])
  expect(stale.stale).toEqual({ fetchedAt: read, error: 'github_unavailable', code: 'github_unavailable' })
  expect((await t.list('state=open&filter=mine')).stale).not.toBeNull()

  env.gh.state.failingLists.delete('acme/widgets')
  env.clock.now += 46_000
  await t.list()
  await events.next((m) => m.channel === 'github:pulls')
  const fresh = await t.list()
  events.close()
  expect(fresh.pulls.map((p) => p.number)).toEqual([7, 9])
  expect(fresh.stale).toBeNull()
})

test('a view’s search terms pick pull requests out of the tab’s from GitHub’s search, kept to the project’s repo', async () => {
  const t = await setup([
    { number: 1, title: 'Product', state: 'open', head: 'a', labels: ['product'] },
    { number: 2, title: 'Draft product', state: 'open', head: 'b', labels: ['product'], draft: true },
    { number: 3, title: 'Assigned', state: 'open', head: 'c', assignees: ['ana'] },
    { number: 4, title: 'Shipped product', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: 'd', labels: ['product'] },
  ])
  const view = (state: string, terms: string) => t.list(`state=${state}&q=${encodeURIComponent(terms)}`)

  expect((await view('open', 'label:product draft:false')).pulls.map((p) => p.number)).toEqual([1])
  expect(searches()).toEqual(['repo:acme/widgets is:pr is:open label:product draft:false'])
  expect((await view('open', 'no:assignee  repo:someone/else org:acme')).pulls.map((p) => p.number)).toEqual([1, 2])
  expect(searches().at(-1)).toBe('repo:acme/widgets is:pr is:open no:assignee')
  expect((await view('merged', 'label:product')).pulls.map((p) => p.number)).toEqual([4])
  expect(searches().at(-1)).toBe('repo:acme/widgets is:pr is:merged label:product')
  expect(listQueries()).toEqual([])
})

test('a bad state, filter or page is refused, and so is a project not on GitHub', async () => {
  const t = await setup([])
  for (const query of ['state=draft', 'filter=everyone', 'page=0', 'filter=mine&q=draft:false', `q=${'a'.repeat(257)}`]) {
    expect((await env.svc.get(`/v1/projects/${t.project.id}/pulls?${query}`)).status).toBe(400)
  }
  const local = await addProject(env.svc, await initRepo())
  expect((await env.svc.get(`/v1/projects/${local.id}/pulls`)).body).toMatchObject({ error: 'no_github_repo' })
})
