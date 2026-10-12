import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import { git } from '@gouda/server/test/repos.ts'
import type { PrLinked, PullCandidate } from '../src/contract.ts'
import { bootGitHub, widgetsProject } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

/** A project on acme/widgets that pushes to a local bare repo, never to GitHub, with a feature worktree off main. */
async function setup() {
  env = await bootGitHub()
  const { repo, project } = await widgetsProject(env.svc)
  const origin = realpathSync(await mkdtemp(join(tmpdir(), 'gouda-origin-')))
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  git(repo, 'remote', 'set-url', '--push', 'origin', origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main')
  const worktree = await createWorktree(env.svc, project, { name: 'Add widgets' })
  return { ...env, repo, origin, project, worktree }
}

async function commit(worktree: Worktree, file: string, message: string) {
  await writeFile(join(worktree.path, file), `${file}\n`)
  git(worktree.path, 'add', file)
  git(worktree.path, 'commit', '-qm', message)
}

const created = (gh: NonNullable<typeof env>['gh']) => gh.state.requests.filter((r) => r.method === 'POST' && r.path === '/repos/acme/widgets/pulls')

test('creating a pull request pushes the branch first, then opens it on GitHub and links it to the worktree', async () => {
  const { svc, gh, origin, worktree } = await setup()
  await commit(worktree, 'a.txt', 'Add a')
  const events = await svc.events()

  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: 'Add widgets', body: 'Adds them.', base: 'main', draft: true })

  expect(res.status).toBe(200)
  expect(git(origin, 'rev-parse', worktree.branch)).toBe(git(worktree.path, 'rev-parse', 'HEAD'))
  expect(JSON.parse(created(gh)[0]!.body)).toEqual({ head: worktree.branch, base: 'main', title: 'Add widgets', body: 'Adds them.', draft: true })
  const pr = res.body as PullRequest
  expect(pr).toMatchObject({ title: 'Add widgets', state: 'draft', headBranch: worktree.branch })
  expect(((await svc.get('/v1/github/prs')).body as Record<string, PullRequest>)[worktree.id]?.number).toBe(pr.number)
  const linked = (await events.next((m) => m.channel === 'github:pr-linked')).payload as PrLinked
  expect(linked).toMatchObject({ worktreeId: worktree.id, pr: { number: pr.number, base: 'main', head: worktree.branch }, via: 'opened' })
  await events.next((m) => m.channel === 'github:prs')
  events.close()
})

test("a worktree's candidate lists its commits not on the base, oldest first, and whether it needs pushing", async () => {
  const { svc, worktree } = await setup()
  await commit(worktree, 'a.txt', 'Add a')
  await commit(worktree, 'b.txt', 'Add b\n\nBecause b.')

  const before = (await svc.get(`/v1/worktrees/${worktree.id}/pull-request/new`)).body as PullCandidate
  expect(before).toMatchObject({ head: worktree.branch, base: 'main', needsPush: true })
  expect(before.commits.map(({ subject, body }) => ({ subject, body }))).toEqual([{ subject: 'Add a', body: '' }, { subject: 'Add b', body: 'Because b.' }])

  git(worktree.path, 'push', '-q', '--set-upstream', 'origin', 'HEAD')
  git(worktree.path, 'update-ref', `refs/remotes/origin/${worktree.branch}-base`, 'HEAD~1')
  const pushed = (await svc.get(`/v1/worktrees/${worktree.id}/pull-request/new?base=${worktree.branch}-base`)).body as PullCandidate
  expect(pushed).toMatchObject({ base: `${worktree.branch}-base`, needsPush: false })
  expect(pushed.commits.map((c) => c.subject)).toEqual(['Add b'])
})

test('a worktree cut from a remote base needs pushing to its own branch, however far it is from the base', async () => {
  const { svc, repo, project } = await setup()
  git(repo, 'update-ref', 'refs/remotes/origin/spike', 'main')
  const worktree = await createWorktree(svc, project, { name: 'Off spike', base: 'origin/spike' })

  const candidate = (await svc.get(`/v1/worktrees/${worktree.id}/pull-request/new`)).body as PullCandidate

  expect(candidate).toMatchObject({ head: worktree.branch, needsPush: true })
})

test('a branch already on origin is not pushed again', async () => {
  const { svc, gh, repo, worktree } = await setup()
  await commit(worktree, 'a.txt', 'Add a')
  git(worktree.path, 'push', '-q', '--set-upstream', 'origin', 'HEAD')
  git(repo, 'remote', 'set-url', '--push', 'origin', join(tmpdir(), 'gouda-no-such-origin'))

  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: 'Add a' })

  expect(res.status).toBe(200)
  expect(JSON.parse(created(gh)[0]!.body)).toMatchObject({ base: 'main', body: '', draft: false })
})

test("GitHub's reason for turning a pull request down comes back as its own words, and the one already open links", async () => {
  const { svc, gh, worktree } = await setup()
  await commit(worktree, 'a.txt', 'Add a')
  gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Made elsewhere', state: 'open', head: worktree.branch }])

  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: 'Add a' })

  expect(res.status).toBe(422)
  expect(res.body).toMatchObject({ error: 'pull_rejected', message: `A pull request already exists for acme:${worktree.branch}.` })
  expect(((await svc.get('/v1/github/prs')).body as Record<string, PullRequest>)[worktree.id]).toMatchObject({ number: 7, title: 'Made elsewhere' })
})

test('a base that could pass as a git option is refused before anything runs', async () => {
  const { svc, gh, origin, worktree } = await setup()
  await commit(worktree, 'a.txt', 'Add a')

  const candidate = await svc.get(`/v1/worktrees/${worktree.id}/pull-request/new?base=--output=x`)
  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: 'Add a', base: '--output=x' })

  expect(candidate.status).toBe(400)
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('unsafe_branch')
  expect(created(gh)).toEqual([])
  expect(execFileSync('git', ['-C', origin, 'branch', '--list', worktree.branch!], { encoding: 'utf8' })).toBe('')
})

test('a rejected push stops before GitHub is asked', async () => {
  const { svc, gh, worktree } = await setup()
  await commit(worktree, 'a.txt', 'Add a')
  await commit(worktree, 'b.txt', 'Add b')
  git(worktree.path, 'push', '-q', '--set-upstream', 'origin', 'HEAD')
  git(worktree.path, 'reset', '-q', '--hard', 'HEAD~1')
  await commit(worktree, 'c.txt', 'Add c')

  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: 'Add a' })

  expect(res.status).toBe(409)
  expect(res.body.error).toBe('push_rejected')
  expect(created(gh)).toEqual([])
})

test('a branch whose push remote isn’t on GitHub is refused before anything is pushed or opened', async () => {
  const { svc, gh, repo, worktree } = await setup()
  const mirror = realpathSync(await mkdtemp(join(tmpdir(), 'gouda-mirror-')))
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', mirror])
  git(repo, 'remote', 'add', 'mirror', mirror)
  git(repo, 'config', `branch.${worktree.branch}.pushRemote`, 'mirror')
  await commit(worktree, 'a.txt', 'Add a')

  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: 'Add widgets', base: 'main' })

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'push_remote_not_github', message: 'This branch pushes to mirror, which isn’t on GitHub, so a pull request can’t be opened from it. Push it to a GitHub remote first.' })
  expect(created(gh)).toEqual([])
  expect(execFileSync('git', ['-C', mirror, 'branch', '--list'], { encoding: 'utf8' })).toBe('')
})

test('a pull request needs a title', async () => {
  const { svc, gh, worktree } = await setup()
  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: '  ' })
  expect(res.status).toBe(400)
  expect(created(gh)).toEqual([])
})

test("the repo's branches are listed for the base picker", async () => {
  const { svc, gh } = await setup()
  gh.state.branches.set('acme/widgets', ['main', 'release', 'develop'])
  expect((await svc.get('/v1/github/repos/acme/widgets/branches')).body).toEqual(['develop', 'main', 'release'])
})
