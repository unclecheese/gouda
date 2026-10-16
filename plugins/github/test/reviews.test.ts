import { afterEach, expect, test } from 'vitest'
import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { PullListPage } from '../src/contract.ts'
import { reviewStatus } from '../src/server/reviews.ts'
import { bootGitHub, graphqlCalls, widgetsProject } from './support.ts'
import type { StubPull } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

const by = (login: string, ...states: string[]) => states.map((state) => ({ author: login, state }))

test('your latest approval or request for changes decides, and a comment with neither, or after one, is feedback', () => {
  expect(reviewStatus([], 'me')).toBe('reviewing')
  expect(reviewStatus(by('ana', 'APPROVED'), 'me')).toBe('reviewing')
  expect(reviewStatus(by('me', 'PENDING'), 'me')).toBe('reviewing')
  expect(reviewStatus(by('me', 'COMMENTED'), 'me')).toBe('in_revision')
  expect(reviewStatus(by('me', 'CHANGES_REQUESTED'), 'me')).toBe('in_revision')
  expect(reviewStatus(by('me', 'CHANGES_REQUESTED', 'APPROVED'), 'me')).toBe('approved')
  expect(reviewStatus(by('Me', 'APPROVED', 'COMMENTED'), 'me')).toBe('approved')
  expect(reviewStatus(by('me', 'APPROVED', 'CHANGES_REQUESTED'), 'me')).toBe('in_revision')
  expect(reviewStatus(by('me', 'APPROVED', 'DISMISSED'), 'me')).toBe('reviewing')
  expect(reviewStatus(by('me', 'APPROVED', 'DISMISSED', 'COMMENTED'), 'me')).toBe('in_revision')
})

async function linked(pulls: (branches: Record<string, string>) => StubPull[], names: string[]) {
  env = await bootGitHub()
  const { project } = await widgetsProject(env.svc)
  const worktrees: Record<string, Worktree> = {}
  for (const name of names) worktrees[name] = await createWorktree(env.svc, project, { name })
  env.gh.state.pulls.set('acme/widgets', pulls(Object.fromEntries(names.map((name) => [name, worktrees[name]!.branch]))))
  const sync = async () => {
    expect((await env!.svc.post('/v1/github/sync', {})).status).toBe(204)
    const prs = (await env!.svc.get('/v1/github/prs')).body as Record<string, PullRequest>
    return (name: string) => prs[worktrees[name]!.id]
  }
  return { project, sync }
}

const reviewReads = (number: number) => env!.gh.state.requests.filter((r) => r.method === 'GET' && r.path.startsWith(`/repos/acme/widgets/pulls/${number}/reviews?`)).length

test('a worktree on someone else’s pull request says where your review of it stands, and one on yours is yours', async () => {
  const t = await linked((b) => [
    { number: 1, title: 'Mine', state: 'open', head: b.mine! },
    { number: 2, title: 'Fresh', state: 'open', head: b.fresh!, author: 'ana', reviews: [{ login: 'bo', state: 'APPROVED' }] },
    { number: 3, title: 'Commented', state: 'open', head: b.commented!, author: 'ana', reviews: [{ login: 'octocat', state: 'COMMENTED' }] },
    { number: 4, title: 'Approved', state: 'open', draft: true, head: b.approved!, author: 'ana', reviews: [{ login: 'octocat', state: 'APPROVED' }] },
    { number: 5, title: 'Again', state: 'open', head: b.again!, author: 'ana', reviews: [{ login: 'octocat', state: 'APPROVED' }], reviewRequests: [{ login: 'octocat' }] },
    { number: 6, title: 'Shipped', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: b.shipped!, author: 'ana' },
  ], ['mine', 'fresh', 'commented', 'approved', 'again', 'shipped'])

  const pr = await t.sync()

  expect(pr('mine')).toMatchObject({ number: 1, author: 'octocat', mine: true, review: null })
  expect(pr('fresh')).toMatchObject({ number: 2, author: 'ana', mine: false, review: 'reviewing' })
  expect(pr('commented')).toMatchObject({ mine: false, review: 'in_revision' })
  expect(pr('approved')).toMatchObject({ mine: false, review: 'approved' })
  expect(pr('again')).toMatchObject({ mine: false, review: 'reviewing' })
  expect(pr('shipped')).toMatchObject({ state: 'merged', mine: false })
  expect([1, 5, 6].map(reviewReads)).toEqual([0, 0, 0])
})

test('a pull request’s reviews are read again only once it has changed', async () => {
  const t = await linked((b) => [
    { number: 2, title: 'Theirs', state: 'open', head: b.theirs!, author: 'ana', updated_at: '2026-10-01T00:00:00Z' },
  ], ['theirs'])
  expect((await t.sync())('theirs')).toMatchObject({ review: 'reviewing' })
  await t.sync()
  expect(reviewReads(2)).toBe(1)

  const pull = env!.gh.state.pulls.get('acme/widgets')![0]!
  pull.reviews = [{ login: 'octocat', state: 'CHANGES_REQUESTED' }]
  pull.updated_at = '2026-10-02T00:00:00Z'

  expect((await t.sync())('theirs')).toMatchObject({ review: 'in_revision' })
  expect(reviewReads(2)).toBe(2)
})

test('others lists everyone’s open pull requests but yours, from GitHub’s search', async () => {
  env = await bootGitHub()
  env.gh.state.pulls.set('acme/widgets', [
    { number: 1, title: 'Mine', state: 'open', head: 'mine' },
    { number: 2, title: 'Theirs', state: 'open', head: 'theirs', author: 'ana' },
    { number: 3, title: 'Their draft', state: 'open', draft: true, head: 'draft', author: 'bo' },
    { number: 4, title: 'Their old one', state: 'closed', head: 'old', author: 'ana' },
  ])
  const { project } = await widgetsProject(env.svc)

  const res = await env.svc.get(`/v1/projects/${project.id}/pulls?state=open&filter=others`)

  expect(res.status).toBe(200)
  expect((res.body as PullListPage).pulls.map((p) => p.number).sort()).toEqual([2, 3])
  const searched = graphqlCalls(env.gh).map((r) => JSON.parse(r.body).variables.q as string | undefined)
  expect(searched).toContain('repo:acme/widgets is:pr is:open -author:@me sort:updated-desc')
})
