import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { git } from '@gouda/server/test/repos.ts'
import { changesPlugin } from '@gouda/plugin-changes/server/plugin.ts'
import type { OpenedPull, PullListPage } from '../src/contract.ts'
import { bootGitHub, widgetsProject } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
const origins: string[] = []
afterEach(async () => {
  await env?.close()
  for (const origin of origins.splice(0)) rmSync(origin, { recursive: true, force: true })
})

/**
 * acme/widgets with a bare origin holding `feature`, which the project's checkout has never fetched, and #8's head
 * as GitHub keeps a fork's, under `refs/pull/8/head`. GitHub lists #7 from `feature`, #8 from a fork and #9 from a
 * branch origin doesn't have.
 */
async function setup() {
  env = await bootGitHub({ plugins: [changesPlugin()] })
  const { repo, project } = await widgetsProject(env.svc)
  const origin = mkdtempSync(join(tmpdir(), 'gouda-origin-'))
  origins.push(origin)
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  git(repo, 'remote', 'set-url', 'origin', origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'switch', '-q', '-c', 'feature')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'Add widgets')
  const sha = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'push', '-q', 'origin', 'feature')
  git(repo, 'switch', '-q', 'main')
  git(repo, 'branch', '-q', '-D', 'feature')
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/feature')
  git(repo, 'switch', '-q', '--detach', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'Theirs')
  const forkSha = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/pull/8/head')
  git(repo, 'switch', '-q', 'main')
  env.gh.state.pulls.set('acme/widgets', [
    { number: 7, title: 'Add widgets', state: 'open', head: 'feature', sha },
    { number: 8, title: 'From a fork', state: 'open', head: 'theirs', headRepo: 'stranger/widgets' },
    { number: 9, title: 'Gone', state: 'open', head: 'gone' },
  ])
  const worktrees = async () => (await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  return { repo, origin, project, sha, forkSha, worktrees, checkout: (number: number) => env.svc.post(`/v1/projects/${project.id}/pulls/${number}/checkout`, {}) }
}

test('checking out a pull request fetches its branch into a new worktree, linked to it at once and marked as made from it', async () => {
  const t = await setup()
  const events = await env.svc.events()
  const res = await t.checkout(7)
  expect(res.status).toBe(201)
  const made = res.body as Worktree
  expect(made).toMatchObject({ branch: 'feature', origin: { kind: 'pull', number: 7 }, prNumber: 7 })
  expect((await events.next((m) => m.channel === 'github:pr-linked')).payload).toMatchObject({ worktreeId: made.id, pr: { number: 7 }, via: 'checkout' })
  events.close()

  const worktree = await waitFor(async () => (await t.worktrees()).find((w) => w.id === made.id && !w.provisioning))
  expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(t.sha)
  expect(git(worktree.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/feature')
  const prs = (await env.svc.get('/v1/github/prs')).body as Record<string, PullRequest>
  expect(prs[made.id]).toMatchObject({ number: 7, headBranch: 'feature' })
  const list = (await env.svc.get(`/v1/projects/${t.project.id}/pulls?state=open&filter=all`)).body as PullListPage
  expect(list.pulls.find((p) => p.number === 7)).toMatchObject({ worktreeId: made.id })

  await env.svc.post('/v1/github/sync', {})
  expect((await env.svc.get('/v1/github/prs')).body[made.id]).toMatchObject({ number: 7 })
})

test('a local branch of the same name that’s behind origin’s is brought up to it before the worktree is made', async () => {
  const t = await setup()
  git(t.repo, 'branch', '-q', 'feature', 'main')

  const res = await t.checkout(7)

  expect(res.status).toBe(201)
  const worktree = await waitFor(async () => (await t.worktrees()).find((w) => w.id === (res.body as Worktree).id && !w.provisioning))
  expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(t.sha)
  expect(git(t.repo, 'rev-parse', 'feature')).toBe(t.sha)
})

test('a local branch of the same name with commits of its own is refused, and nothing is made', async () => {
  const t = await setup()
  git(t.repo, 'switch', '-q', '-c', 'feature')
  git(t.repo, 'commit', '-q', '--allow-empty', '-m', 'Mine')
  const mine = git(t.repo, 'rev-parse', 'HEAD')
  git(t.repo, 'switch', '-q', 'main')

  const res = await t.checkout(7)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'branch_diverged', message: 'Your feature branch has commits origin’s doesn’t, so #7 can’t be checked out over it. Rename or reset it first.' })
  expect(await t.worktrees()).toHaveLength(1)
  expect(git(t.repo, 'rev-parse', 'feature')).toBe(mine)
})

test('a pull request already checked out is refused, naming its worktree', async () => {
  const t = await setup()
  const made = (await t.checkout(7)).body as Worktree
  const again = await t.checkout(7)
  expect([again.status, again.body.error, again.body.worktreeId]).toEqual([409, 'pull_checked_out', made.id])
  expect(await t.worktrees()).toHaveLength(2)
})

test('a fork’s pull request checks out read-only into pr/<n> at its head, from a private ref, and stays linked', async () => {
  const t = await setup()
  const res = await t.checkout(8)
  expect(res.status).toBe(201)
  const made = res.body as Worktree
  expect(made).toMatchObject({ branch: 'pr/8', origin: { kind: 'pull', number: 8, fork: true }, prNumber: 8 })

  const worktree = await waitFor(async () => (await t.worktrees()).find((w) => w.id === made.id && !w.provisioning))
  expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(t.forkSha)
  expect(git(t.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/gouda/pull')).toBe(`refs/gouda/pull/8 ${t.forkSha}`)
  expect(git(t.repo, 'for-each-ref', '--format=%(upstream)', 'refs/heads/pr/8')).toBe('')
  expect(existsSync(join(t.repo, '.git', 'FETCH_HEAD'))).toBe(false)

  await env.svc.post('/v1/github/sync', {})
  expect((await env.svc.get('/v1/github/prs')).body[made.id]).toMatchObject({ number: 8, headBranch: 'theirs' })
})

test('a fork’s pull request worktree refuses to push, and pushes nothing', async () => {
  const t = await setup()
  const made = (await t.checkout(8)).body as Worktree
  await waitFor(async () => (await t.worktrees()).find((w) => w.id === made.id && !w.provisioning))

  const push = await env.svc.post(`/v1/worktrees/${made.id}/changes/push`, {})
  const pushTo = await env.svc.post(`/v1/worktrees/${made.id}/changes/push`, { remote: 'origin' })

  expect(push.status).toBe(409)
  expect(push.body).toEqual({ error: 'fork_push', message: '#8 comes from a fork, so this worktree is read-only: Gouda can’t push to the fork’s branch.' })
  expect(pushTo.body.error).toBe('fork_push')
  expect(git(t.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/feature\nrefs/heads/main')
})

test('a fork’s pull request already checked out is refused, naming its worktree', async () => {
  const t = await setup()
  const made = (await t.checkout(8)).body as Worktree
  const again = await t.checkout(8)
  expect([again.status, again.body.error, again.body.worktreeId]).toEqual([409, 'pull_checked_out', made.id])
  expect(await t.worktrees()).toHaveLength(2)
})

test('a fork’s pull request GitHub no longer has a head for fails before any worktree is made', async () => {
  const t = await setup()
  git(t.origin, 'update-ref', '-d', 'refs/pull/8/head')
  const res = await t.checkout(8)
  expect([res.status, res.body.error]).toEqual([409, 'fetch_failed'])
  expect(await t.worktrees()).toHaveLength(1)
  expect(git(t.repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/pr')).toBe('')
})

test('a branch origin doesn’t have fails the checkout before any worktree is made', async () => {
  const t = await setup()
  const res = await t.checkout(9)
  expect([res.status, res.body.error]).toEqual([409, 'fetch_failed'])
  expect(res.body.message).toContain('gone')
  expect(await t.worktrees()).toHaveLength(1)
})

test('a pull request GitHub doesn’t have is not found', async () => {
  const t = await setup()
  const res = await t.checkout(40)
  expect([res.status, res.body.error]).toEqual([404, 'pull_not_found'])
})

const open = (body: Record<string, unknown>) => env.svc.post('/v1/github/pulls/open', body)

test('a pull request named by its repo opens the worktree that has it, checked out for it the first time', async () => {
  const t = await setup()
  const first = await open({ repo: 'Acme/Widgets', number: 7, projectId: t.project.id })
  expect(first.status).toBe(200)
  const opened = first.body as OpenedPull
  expect(opened).toMatchObject({ created: true, review: false, worktree: { branch: 'feature', prNumber: 7 } })

  const again = (await open({ repo: 'acme/widgets', number: 7 })).body as OpenedPull
  expect([again.created, again.worktree.id]).toEqual([false, opened.worktree.id])
  expect(await t.worktrees()).toHaveLength(2)
})

test('someone else’s pull request opens as a review', async () => {
  const t = await setup()
  const pulls = env.gh.state.pulls.get('acme/widgets')!
  pulls[0] = { ...pulls[0]!, author: 'hubot' }
  const opened = (await open({ repo: 'acme/widgets', number: 7, projectId: t.project.id })).body as OpenedPull
  expect([opened.created, opened.review]).toEqual([true, true])
})

test('a pull request checked out while a sync is reading GitHub stays linked, and a review, when that sync lands', async () => {
  const t = await setup()
  const pulls = env.gh.state.pulls.get('acme/widgets')!
  pulls[0] = { ...pulls[0]!, author: 'hubot' }
  let release!: () => void
  env.gh.state.holdLists = new Promise((resolve) => (release = resolve))
  const syncing = env.svc.post('/v1/github/sync', {})
  await waitFor(async () => env.gh.state.requests.some((r) => r.body.includes('query OpenPulls')))

  const opened = (await open({ repo: 'acme/widgets', number: 7, projectId: t.project.id })).body as OpenedPull
  expect([opened.created, opened.review]).toEqual([true, true])
  release()
  await syncing

  const prs = (await env.svc.get('/v1/github/prs')).body as Record<string, PullRequest>
  expect(prs[opened.worktree.id]).toMatchObject({ number: 7, mine: false })
  expect((await t.worktrees()).find((w) => w.id === opened.worktree.id)!.prNumber).toBe(7)
})

test('a fork’s pull request is checked out only when asked to, and refused with its title before', async () => {
  const t = await setup()
  const refused = await open({ repo: 'acme/widgets', number: 8 })
  expect([refused.status, refused.body.error, refused.body.title]).toEqual([409, 'pull_from_fork', 'From a fork'])
  expect(await t.worktrees()).toHaveLength(1)

  const opened = (await open({ repo: 'acme/widgets', number: 8, fork: true })).body as OpenedPull
  expect(opened).toMatchObject({ created: true, worktree: { branch: 'pr/8' } })
})

test('a repo no project is, or a pull request that isn’t one, is refused', async () => {
  await setup()
  const elsewhere = await open({ repo: 'acme/gadgets', number: 7 })
  expect([elsewhere.status, elsewhere.body.error]).toEqual([404, 'no_project'])
  expect((await open({ repo: 'acme/widgets', number: 0 })).status).toBe(400)
  expect((await open({ repo: 'not a repo', number: 7 })).status).toBe(400)
})
