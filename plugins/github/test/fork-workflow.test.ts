import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { changesPlugin } from '@gouda/plugin-changes/server/plugin.ts'
import type { PullListPage } from '../src/contract.ts'
import { bootGitHub } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
const bares: string[] = []
afterEach(async () => {
  await env?.close()
  env = undefined
  for (const dir of bares.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function bare(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-bare-')))
  bares.push(dir)
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', dir])
  return dir
}

/**
 * A fork-workflow project: origin is me/widgets, my fork, and upstream is acme/widgets, which gh marks as the base.
 * Both URLs are GitHub's, rewritten to local bare repos, and the project has a worktree off main.
 */
async function forkProject() {
  env = await bootGitHub({ env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }, plugins: [changesPlugin()] })
  const fork = bare()
  const upstream = bare()
  const repo = await initRepo({ origin: 'git@github.com:me/widgets.git' })
  git(repo, 'remote', 'add', 'upstream', 'https://github.com/acme/widgets.git')
  git(repo, 'config', `url.${fork}.insteadOf`, 'git@github.com:me/widgets.git')
  git(repo, 'config', `url.${upstream}.insteadOf`, 'https://github.com/acme/widgets.git')
  git(repo, 'config', 'remote.upstream.gh-resolved', 'base')
  git(repo, 'push', '-q', 'upstream', 'main')
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'fetch', '-q', '--all')
  const project = await addProject(env.svc, repo)
  expect(project).toMatchObject({ baseRemote: 'upstream', githubRepo: 'acme/widgets' })
  const worktree = await createWorktree(env.svc, project, { name: 'Add widgets' })
  return { ...env, repo, fork, upstream, project, worktree }
}

const linked = async (worktree: Worktree) => {
  await env!.svc.post('/v1/github/sync', {})
  return ((await env!.svc.get('/v1/github/prs')).body as Record<string, PullRequest>)[worktree.id] ?? null
}

test('a pull request from my fork’s branch into upstream links to the worktree on that branch', async () => {
  const { gh, worktree } = await forkProject()
  gh.state.pulls.set('acme/widgets', [{ number: 4, title: 'Add widgets', state: 'open', head: worktree.branch, headRepo: 'me/widgets' }])

  expect(await linked(worktree)).toMatchObject({ number: 4, headBranch: worktree.branch })
})

test('a stranger’s fork, or upstream itself, with the same branch name never links', async () => {
  const { gh, worktree } = await forkProject()
  gh.state.pulls.set('acme/widgets', [
    { number: 5, title: 'Theirs', state: 'open', head: worktree.branch, headRepo: 'stranger/widgets' },
    { number: 6, title: 'Upstream’s', state: 'open', head: worktree.branch },
  ])
  gh.state.pulls.set('me/widgets', [{ number: 1, title: 'Into my fork', state: 'open', head: worktree.branch }])

  expect(await linked(worktree)).toBeNull()
})

test('a branch pushed to the base remote links to upstream’s own pull request, as with one remote', async () => {
  const { gh, repo, worktree } = await forkProject()
  git(repo, 'config', `branch.${worktree.branch}.pushRemote`, 'upstream')
  gh.state.pulls.set('acme/widgets', [
    { number: 5, title: 'Theirs', state: 'open', head: worktree.branch, headRepo: 'me/widgets' },
    { number: 6, title: 'Upstream’s', state: 'open', head: worktree.branch },
  ])

  expect(await linked(worktree)).toMatchObject({ number: 6 })
})

test('creating a pull request pushes to my fork and opens it on upstream from me:branch', async () => {
  const { svc, gh, fork, worktree } = await forkProject()
  await writeFile(join(worktree.path, 'a.txt'), 'a\n')
  git(worktree.path, 'add', 'a.txt')
  git(worktree.path, 'commit', '-qm', 'Add a')

  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: 'Add widgets', base: 'main' })

  expect(res.status).toBe(200)
  expect(git(fork, 'rev-parse', worktree.branch)).toBe(git(worktree.path, 'rev-parse', 'HEAD'))
  const posted = gh.state.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/pulls'))
  expect(posted.map((r) => r.path)).toEqual(['/repos/acme/widgets/pulls'])
  expect(JSON.parse(posted[0]!.body)).toMatchObject({ head: `me:${worktree.branch}`, base: 'main' })
  expect(await linked(worktree)).toMatchObject({ number: (res.body as PullRequest).number })
})

test('when upstream already has my fork’s pull request open, that one is linked', async () => {
  const { svc, gh, repo, worktree } = await forkProject()
  git(repo, 'push', '-q', 'origin', worktree.branch)
  git(repo, 'fetch', '-q', 'origin')
  gh.state.pulls.set('acme/widgets', [
    { number: 6, title: 'Upstream’s', state: 'open', head: worktree.branch },
    { number: 9, title: 'Mine', state: 'open', head: worktree.branch, headRepo: 'me/widgets' },
  ])

  const res = await svc.post(`/v1/worktrees/${worktree.id}/pull-request`, { title: 'Again', base: 'main' })

  expect(res.body).toMatchObject({ error: 'pull_rejected' })
  expect(((await svc.get('/v1/github/prs')).body as Record<string, PullRequest>)[worktree.id]).toMatchObject({ number: 9 })
})

test('checking out a same-repo pull request fetches its branch from the base remote, not my fork’s copy, and it stays linked', async () => {
  const { svc, gh, repo, project } = await forkProject()
  git(repo, 'switch', '-q', '-c', 'feature')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'Add widgets')
  const sha = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'push', '-q', 'upstream', 'feature')
  git(repo, 'switch', '-q', '-C', 'feature', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'Something else on my fork')
  git(repo, 'push', '-q', 'origin', 'feature')
  git(repo, 'switch', '-q', 'main')
  git(repo, 'branch', '-q', '-D', 'feature')
  git(repo, 'update-ref', '-d', 'refs/remotes/upstream/feature')
  gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Add widgets', state: 'open', head: 'feature', sha }])

  const res = await svc.post(`/v1/projects/${project.id}/pulls/7/checkout`, {})

  expect(res.status).toBe(201)
  const made = await waitFor(async () => ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]).find((w) => w.id === (res.body as Worktree).id && !w.provisioning))
  expect(git(made.path, 'rev-parse', 'HEAD')).toBe(sha)
  expect(git(made.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('upstream/feature')
  expect(await linked(made)).toMatchObject({ number: 7 })
})

test('a pull request from my fork is listed as mine and checks out on its branch, tracking and pushing to my fork', async () => {
  const { svc, gh, repo, fork, project } = await forkProject()
  git(repo, 'switch', '-q', '-c', 'mine')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'Mine')
  const sha = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'push', '-q', 'origin', 'mine')
  git(repo, 'switch', '-q', 'main')
  git(repo, 'branch', '-q', '-D', 'mine')
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/mine')
  gh.state.pulls.set('acme/widgets', [
    { number: 4, title: 'Mine', state: 'open', head: 'mine', headRepo: 'me/widgets', sha },
    { number: 5, title: 'Theirs', state: 'open', head: 'theirs', headRepo: 'stranger/widgets' },
  ])

  const list = (await svc.get(`/v1/projects/${project.id}/pulls?state=open&filter=all`)).body as PullListPage
  expect(list.pulls.map((p) => [p.number, p.fork])).toEqual([[4, false], [5, true]])

  const res = await svc.post(`/v1/projects/${project.id}/pulls/4/checkout`, {})

  expect(res.status).toBe(201)
  expect(res.body).toMatchObject({ branch: 'mine', origin: { kind: 'pull', number: 4 } })
  expect((res.body as Worktree).origin).not.toHaveProperty('fork')
  const made = await waitFor(async () => ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]).find((w) => w.id === (res.body as Worktree).id && !w.provisioning))
  expect(git(made.path, 'rev-parse', 'HEAD')).toBe(sha)
  expect(git(made.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/mine')
  expect(git(repo, 'config', 'branch.mine.pushRemote')).toBe('origin')
  expect(await linked(made)).toMatchObject({ number: 4 })

  await writeFile(join(made.path, 'a.txt'), 'a\n')
  git(made.path, 'add', 'a.txt')
  git(made.path, 'commit', '-qm', 'Add a')
  const push = await svc.post(`/v1/worktrees/${made.id}/changes/push`, {})
  expect(push.status).toBe(200)
  expect(git(fork, 'rev-parse', 'mine')).toBe(git(made.path, 'rev-parse', 'HEAD'))
})
