import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, ProjectRemotes, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from './helpers.ts'
import { git, initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }

async function bareRepo(): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'gouda-bare-')))
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', dir])
  return dir
}

/** A repo whose origin is a fork, both bare: origin and upstream each have main, and upstream's HEAD is `trunk`. */
async function forkRepo() {
  const [origin, upstream] = [await bareRepo(), await bareRepo()]
  const repo = await initRepo({ origin })
  git(repo, 'remote', 'add', 'upstream', upstream)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'push', '-q', 'upstream', 'main', 'main:trunk')
  git(upstream, 'symbolic-ref', 'HEAD', 'refs/heads/trunk')
  git(repo, 'fetch', '-q', 'upstream')
  return { repo, origin, upstream }
}

const remotesOf = async (project: Project) => (await svc.get(`/v1/projects/${project.id}/remotes`)).body as ProjectRemotes

test('the base remote is the one gh marked as the base, and the default branch comes from it', async () => {
  svc = await bootService({ env })
  const { repo } = await forkRepo()
  git(repo, 'config', 'remote.upstream.gh-resolved', 'base')

  const project = await addProject(svc, repo)

  expect(project).toMatchObject({ baseRemote: 'upstream', defaultBranch: 'trunk' })
})

test('a base remote whose HEAD can’t be read takes its own main, master or develop, not the local one', async () => {
  svc = await bootService({ env })
  const { repo, upstream } = await forkRepo()
  git(repo, 'push', '-q', 'upstream', 'main:develop')
  git(upstream, 'symbolic-ref', 'HEAD', 'refs/heads/nope')
  git(upstream, 'branch', '-q', '-D', 'main', 'trunk')
  git(repo, 'fetch', '-q', '--prune', 'upstream')
  git(repo, 'remote', 'set-head', 'upstream', '--delete')
  const project = await addProject(svc, repo)

  const res = await svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'upstream' })

  expect(res.body).toMatchObject({ baseRemote: 'upstream', defaultBranch: 'develop' })
})

test('with nothing marked, the base remote is origin', async () => {
  svc = await bootService({ env })
  const { repo } = await forkRepo()

  const project = await addProject(svc, repo)

  expect(project).toMatchObject({ baseRemote: 'origin', defaultBranch: 'main' })
})

test('choosing another base remote re-reads the GitHub repo and the default branch, asking the remote where its HEAD is when the repo has no record of it', async () => {
  svc = await bootService({ env })
  const { repo, origin, upstream } = await forkRepo()
  git(repo, 'remote', 'set-head', 'upstream', '--delete')
  git(repo, 'remote', 'set-url', 'origin', 'git@github.com:me/widgets.git')
  git(repo, 'remote', 'set-url', 'upstream', 'https://github.com/acme/widgets.git')
  git(repo, 'config', `url.${origin}.insteadOf`, 'git@github.com:me/widgets.git')
  git(repo, 'config', `url.${upstream}.insteadOf`, 'https://github.com/acme/widgets.git')
  const project = await addProject(svc, repo)
  expect(project).toMatchObject({ baseRemote: 'origin', githubRepo: 'me/widgets' })
  const events = await svc.events()

  const res = await svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'upstream' })

  expect(res.body).toMatchObject({ baseRemote: 'upstream', githubRepo: 'acme/widgets', defaultBranch: 'trunk', name: project.name })
  await events.next((m) => m.channel === 'projects:changed')
  expect((await remotesOf(project)).base).toBe('upstream')
  events.close()
})

test('starting re-reads each project’s GitHub repo, so a remote changed while Gouda was closed is picked up', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-data-'))
  svc = await bootService({ env, dataDir })
  const { repo } = await forkRepo()
  const project = await addProject(svc, repo)
  expect(project.githubRepo).toBeNull()
  await svc.close()

  git(repo, 'remote', 'set-url', 'origin', 'git@github.com:/acme/widgets.git')
  svc = await bootService({ env, dataDir })
  await waitFor(async () => ((await svc.get(`/v1/projects`)).body as Project[])[0]?.githubRepo === 'acme/widgets')
})

test('a base remote has to be one of the project’s remotes', async () => {
  svc = await bootService({ env })
  const project = await addProject(svc, (await forkRepo()).repo)

  const res = await svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'nowhere' })

  expect(res.status).toBe(400)
  expect(res.body.error).toBe('unknown_remote')
})

test('remotes are read live, with credentials masked and each one’s GitHub repo', async () => {
  svc = await bootService({ env })
  const { repo, upstream } = await forkRepo()
  git(repo, 'remote', 'set-url', 'origin', 'https://x-access-token:ghp_secret@github.com/me/widgets.git')
  const project = await addProject(svc, repo)

  expect(await remotesOf(project)).toEqual({
    base: 'origin',
    remotes: [
      { name: 'origin', url: 'https://***@github.com/me/widgets.git', githubRepo: 'me/widgets' },
      { name: 'upstream', url: upstream, githubRepo: null },
    ],
  })
})

test('a remote changed outside Gouda moves the project’s GitHub repo once refreshed, and reading the remotes changes nothing', async () => {
  svc = await bootService({ env })
  const repo = await initRepo({ origin: 'git@github.com:me/widgets.git' })
  const project = await addProject(svc, repo)
  git(repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/widgets.git')
  const events = await svc.events()

  expect((await remotesOf(project)).remotes[0]).toMatchObject({ githubRepo: 'acme/widgets' })
  expect(((await svc.get('/v1/projects')).body as Project[])[0]).toMatchObject({ githubRepo: 'me/widgets' })

  const refreshed = await svc.post(`/v1/projects/${project.id}/remotes/refresh`, {})

  expect(refreshed.body).toMatchObject({ base: 'origin', remotes: [{ name: 'origin', githubRepo: 'acme/widgets' }] })
  expect(((await svc.get('/v1/projects')).body as Project[])[0]).toMatchObject({ githubRepo: 'acme/widgets' })
  await events.next((m) => m.channel === 'projects:changed')
  events.close()
})

test('choosing another base remote publishes git:remotes and reads every worktree’s status again', async () => {
  svc = await bootService({ env })
  const { repo } = await forkRepo()
  const project = await addProject(svc, repo)
  const [primary] = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  const events = await svc.events()

  await svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'upstream' })

  await events.next((m) => m.channel === 'git:remotes' && (m.payload as { projectId: string }).projectId === project.id)
  await events.next((m) => m.channel === 'git:status' && (m.payload as { worktreeId: string }).worktreeId === primary!.id)
  events.close()
})

test('adding a remote publishes git:remotes and reads every worktree’s status again', async () => {
  svc = await bootService({ env })
  const { repo } = await forkRepo()
  const project = await addProject(svc, repo)
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const [primary] = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  const fork = await bareRepo()
  const events = await svc.events()

  const res = await svc.post(`/v1/projects/${project.id}/remotes`, { name: 'jane', url: fork })

  expect(res.status).toBe(201)
  expect((res.body as ProjectRemotes).remotes.map((r) => r.name)).toEqual(['origin', 'upstream', 'jane'])
  expect(git(repo, 'remote', 'get-url', 'jane')).toBe(fork)
  await events.next((m) => m.channel === 'git:remotes' && (m.payload as { projectId: string }).projectId === project.id)
  for (const worktree of [primary!, feature]) await events.next((m) => m.channel === 'git:status' && (m.payload as { worktreeId: string }).worktreeId === worktree.id)
  events.close()
})

test('adding a remote refuses unsafe URLs, bad names and a name already taken', async () => {
  svc = await bootService({ env })
  const project = await addProject(svc, (await forkRepo()).repo)
  const add = (name: string, url: string) => svc.post(`/v1/projects/${project.id}/remotes`, { name, url })

  expect((await add('evil', 'ext::sh -c touch% /tmp/pwned')).body.error).toBe('bad_remote_url')
  expect((await add('evil', 'fd::17')).body.error).toBe('bad_remote_url')
  expect((await add('evil', '-uhelp')).body.error).toBe('bad_remote_url')
  expect((await add('-x', 'https://github.com/jane/widgets.git')).body.error).toBe('bad_remote_name')
  const taken = await add('upstream', 'https://github.com/jane/widgets.git')
  expect(taken).toMatchObject({ status: 409, body: { error: 'remote_exists' } })
  expect((await remotesOf(project)).remotes.map((r) => r.name)).toEqual(['origin', 'upstream'])
})

test('removing a remote drops it and its branches, but the base remote can’t be removed', async () => {
  svc = await bootService({ env })
  const { repo } = await forkRepo()
  git(repo, 'config', 'remote.upstream.gh-resolved', 'base')
  git(repo, 'fetch', '-q', 'origin')
  const project = await addProject(svc, repo)
  const events = await svc.events()

  const refused = await svc.del(`/v1/projects/${project.id}/remotes/upstream`)
  expect(refused).toMatchObject({ status: 409, body: { error: 'remote_in_use' } })

  const res = await svc.del(`/v1/projects/${project.id}/remotes/origin`)
  expect(res.status).toBe(200)
  expect((res.body as ProjectRemotes).remotes.map((r) => r.name)).toEqual(['upstream'])
  expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin')).toBe('')
  await events.next((m) => m.channel === 'git:remotes')
  expect((await svc.del(`/v1/projects/${project.id}/remotes/origin`)).status).toBe(404)
  events.close()
})
