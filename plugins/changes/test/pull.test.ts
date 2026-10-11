import { writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus, Worktree } from '@gouda/protocol/domain.ts'
import { bootWithAgents, newSession, prompt, waitForState } from '@gouda/plugin-agents/test/support.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { changesPlugin, type ChangesPluginOptions } from '../src/server/plugin.ts'
import { bareRepo, commit, httpRemote, otherClone, pushTheirs } from './remote.ts'

let svc: TestService
let server: Server | undefined
afterEach(async () => {
  await svc?.close()
  server?.closeAllConnections()
  server?.close()
  server = undefined
})

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }

async function setup(origin?: string, options: ChangesPluginOptions = {}) {
  svc = await bootService({ plugins: [changesPlugin(options)], env })
  const repo = await initRepo({ origin })
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  if (origin) git(repo, 'push', '-q', '-u', 'origin', 'main')
  return { repo, project, worktree }
}

const status = async (id: string) => (await svc.get(`/v1/worktrees/${id}/status`)).body as GitStatus
const fetchOrigin = (id: string) => svc.post(`/v1/worktrees/${id}/changes/fetch`)
const pull = (id: string, body?: unknown) => svc.post(`/v1/worktrees/${id}/changes/pull`, body)

test('fetch brings in what origin has, so the branch reads as behind', async () => {
  const origin = await bareRepo()
  const { worktree } = await setup(origin)
  await pushTheirs(origin, 'theirs.txt')
  expect(await status(worktree.id)).toMatchObject({ behind: 0 })
  const events = await svc.events()

  const res = await fetchOrigin(worktree.id)

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ upstream: 'origin/main', ahead: 0, behind: 1 })
  await events.next((m) => m.channel === 'git:status' && (m.payload as { status: GitStatus }).status.behind === 1)
  events.close()
})

test('a fetch that brings nothing new publishes no status, so the editor has nothing to reload', async () => {
  const origin = await bareRepo()
  const { worktree } = await setup(origin)
  await fetchOrigin(worktree.id)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const events = await svc.events()

  expect((await fetchOrigin(worktree.id)).status).toBe(200)
  await new Promise((resolve) => setTimeout(resolve, 300))

  expect(events.received.filter((m) => m.channel === 'git:status')).toEqual([])
  events.close()
})

test('pull fast-forwards the branch to origin', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await pushTheirs(origin, 'theirs.txt')

  const res = await pull(worktree.id)

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ ahead: 0, behind: 0 })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(origin, 'rev-parse', 'main'))
  expect(git(repo, 'log', '-1', '--format=%s')).toBe('Add theirs.txt')
})

test('a worktree cut from another base pulls from origin’s copy of its own branch', async () => {
  const origin = await bareRepo()
  const { repo, project } = await setup(origin)
  git(repo, 'push', '-q', 'origin', 'main:spike')
  git(repo, 'fetch', '-q', 'origin')
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'origin/spike' })
  git(worktree.path, 'push', '-q', 'origin', 'HEAD:refs/heads/feature')
  const other = await otherClone(origin)
  git(other, 'checkout', '-q', 'feature')
  await commit(other, 'feature.txt')
  git(other, 'push', '-q', 'origin', 'feature')

  const res = await pull(worktree.id)

  expect(res.status).toBe(200)
  expect(git(worktree.path, 'log', '-1', '--format=%s')).toBe('Add feature.txt')
  expect(res.body.status).toMatchObject({ upstream: 'origin/feature', behind: 0 })
})

test('a pull that would need a merge is refused with the next step, and changes nothing', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await pushTheirs(origin, 'theirs.txt')
  await commit(repo, 'mine.txt')
  const head = git(repo, 'rev-parse', 'HEAD')

  const res = await pull(worktree.id)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'pull_not_fast_forward', message: expect.stringMatching(/Pull with rebase/) })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(await status(worktree.id)).toMatchObject({ ahead: 1, behind: 1 })
})

test('a pull that would overwrite uncommitted changes is refused', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await pushTheirs(origin, 'README.md', 'theirs\n')
  await writeFile(join(repo, 'README.md'), 'mine\n')

  const res = await pull(worktree.id)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'pull_conflict', message: expect.stringMatching(/uncommitted/) })
  expect(git(repo, 'status', '--porcelain')).toBe('M README.md')
})

test('a branch origin has no copy of has nothing to pull', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'fresh', base: 'main' })

  const res = await pull(worktree.id)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'no_upstream', message: expect.stringMatching(/Publish/) })
})

test('a repo with no remote has nothing to fetch or pull from', async () => {
  const { worktree } = await setup()
  for (const res of [await fetchOrigin(worktree.id), await pull(worktree.id)]) {
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'no_remote', message: expect.stringMatching(/no remote/i) })
  }
})

test('a remote that refuses the credentials reports an auth failure', async () => {
  const remote = await httpRemote((_req, res) => {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' })
    res.end()
  })
  server = remote.server
  const { worktree } = await setup(undefined)
  git(worktree.path, 'remote', 'add', 'origin', remote.url)

  const res = await fetchOrigin(worktree.id)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'auth', message: expect.stringMatching(/sign in/i) })
})

test('a remote that never answers times out rather than hanging', async () => {
  const remote = await httpRemote()
  server = remote.server
  const { worktree } = await setup(undefined, { timeouts: { networkMs: 500 } })
  git(worktree.path, 'remote', 'add', 'origin', remote.url)
  const started = Date.now()

  const res = await fetchOrigin(worktree.id)

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'timeout', message: expect.stringMatching(/didn't answer/) })
  expect(Date.now() - started).toBeLessThan(5_000)
})

test('an archived worktree refuses to fetch or pull', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'old', base: 'main' })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(200)

  for (const res of [await fetchOrigin(worktree.id), await pull(worktree.id)]) {
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: 'worktree_unavailable' })
  }
})

test('a pull while Claude is mid-turn in the worktree asks first, and goes ahead when forced', async () => {
  const origin = await bareRepo()
  const booted = await bootWithAgents({ plugins: (agents) => [changesPlugin({ busy: [agents.busy] })] })
  svc = booted.svc
  const repo = await initRepo({ origin })
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  git(repo, 'push', '-q', '-u', 'origin', 'main')
  await pushTheirs(origin, 'theirs.txt')
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')

  const refused = await pull(worktree.id)
  expect(refused.status).toBe(409)
  expect(refused.body).toEqual({ error: 'worktree_busy', message: 'Claude is working in this worktree.' })
  expect(git(repo, 'log', '-1', '--format=%s')).toBe('init')
  expect((await fetchOrigin(worktree.id)).status).toBe(200)

  const forced = await pull(worktree.id, { force: true })
  expect(forced.status).toBe(200)
  expect(git(repo, 'log', '-1', '--format=%s')).toBe('Add theirs.txt')
})

test('while one git action runs in a worktree, another that changes it is refused rather than interleaved', async () => {
  let reached: () => void
  const asked = new Promise<void>((resolve) => (reached = resolve))
  const remote = await httpRemote(() => reached())
  server = remote.server
  const { repo, worktree } = await setup(undefined, { timeouts: { networkMs: 2_000 } })
  git(repo, 'remote', 'add', 'origin', remote.url)
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  await writeFile(join(repo, 'README.md'), 'mine\n')
  const pulling = pull(worktree.id)
  await asked

  const post = (route: string, body?: unknown) => svc.post(`/v1/worktrees/${worktree.id}/changes/${route}`, body)
  for (const res of [
    await pull(worktree.id),
    await post('rebase'),
    await post('continue'),
    await post('abort'),
    await post('discard', { paths: ['README.md'], force: true }),
    await post('discard-all', { force: true }),
    await post('commit', { message: 'Reworded', amend: true }),
    await post('commit', { message: 'Mine', all: true }),
    await post('stage', { paths: ['README.md'] }),
    await post('unstage', { paths: ['README.md'] }),
    await post('lines', { path: 'README.md', side: 'unstaged', action: 'stage', digest: 'any', lines: [2] }),
  ]) {
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'worktree_busy', message: 'Another git action is running.' })
  }
  expect(git(repo, 'status', '--porcelain')).toBe('M README.md')
  expect((await pulling).body).toMatchObject({ error: 'timeout' })
  expect((await post('discard', { paths: ['README.md'] })).status).toBe(200)
})
