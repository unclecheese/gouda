import { afterEach, expect, test } from 'vitest'
import type { GitStatus, Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { changesPlugin } from '../src/server/plugin.ts'
import { bareRepo, commit, otherClone } from './remote.ts'

let svc: TestService
afterEach(async () => svc?.close())

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }

/**
 * A repo with three bare remotes, each with `main`: origin, a fork and upstream, which `main` tracks as a branch cut
 * from `upstream/main` would.
 */
async function setup(configure: (repo: string) => void = () => {}) {
  const [origin, fork, upstream] = [await bareRepo(), await bareRepo(), await bareRepo()]
  const repo = await initRepo({ origin })
  git(repo, 'remote', 'add', 'fork', fork)
  git(repo, 'remote', 'add', 'upstream', upstream)
  git(repo, 'push', '-q', 'upstream', 'main')
  git(repo, 'fetch', '-q', 'upstream')
  git(repo, 'branch', '-q', '-u', 'upstream/main')
  configure(repo)
  svc = await bootService({ plugins: [changesPlugin()], env })
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, origin, fork, upstream, worktree }
}

const status = async (id: string) => (await svc.get(`/v1/worktrees/${id}/status`)).body as GitStatus
const post = (id: string, action: string, body?: unknown) => svc.post(`/v1/worktrees/${id}/changes/${action}`, body)
const has = (bare: string, branch: string) => git(bare, 'branch', '--list', branch) !== ''

test('with nothing set, a branch tracking upstream pushes to origin and measures against it', async () => {
  const { repo, origin, upstream, worktree } = await setup()
  await commit(repo, 'mine.txt')
  expect(await status(worktree.id)).toMatchObject({ remote: 'origin', upstream: null })

  const res = await post(worktree.id, 'push')

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 })
  expect(git(origin, 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'HEAD'))
  expect(git(upstream, 'rev-parse', 'main')).not.toBe(git(repo, 'rev-parse', 'HEAD'))
})

test('remote.pushDefault wins over origin, and ahead and behind count against its copy', async () => {
  const { repo, fork, worktree } = await setup((repo) => git(repo, 'config', 'remote.pushDefault', 'fork'))

  expect((await post(worktree.id, 'push')).body.status).toMatchObject({ remote: 'fork', upstream: 'fork/main', ahead: 0 })
  expect(git(fork, 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'HEAD'))

  await commit(repo, 'mine.txt')
  const other = await otherClone(fork)
  await commit(other, 'theirs.txt')
  git(other, 'push', '-q', 'origin', 'main')
  git(repo, 'fetch', '-q', 'fork')
  expect(await status(worktree.id)).toMatchObject({ remote: 'fork', upstream: 'fork/main', ahead: 1, behind: 1 })
})

test('branch.<b>.pushRemote wins over remote.pushDefault', async () => {
  const { origin, fork, worktree } = await setup((repo) => {
    git(repo, 'config', 'remote.pushDefault', 'origin')
    git(repo, 'config', 'branch.main.pushRemote', 'fork')
  })

  expect((await post(worktree.id, 'push')).body.status).toMatchObject({ remote: 'fork', upstream: 'fork/main' })
  expect(has(fork, 'main')).toBe(true)
  expect(has(origin, 'main')).toBe(false)
})

test('a rewritten branch and a force push’s lease are both read against the push remote’s copy', async () => {
  const { repo, fork, worktree } = await setup((repo) => git(repo, 'config', 'remote.pushDefault', 'fork'))
  await post(worktree.id, 'push')
  git(repo, 'commit', '-q', '--amend', '-m', 'init again')

  const rewritten = await post(worktree.id, 'push')
  expect(rewritten.status).toBe(409)
  expect(rewritten.body.message).toMatch(/so fork's copy no longer fits/)

  const other = await otherClone(fork)
  await commit(other, 'theirs.txt')
  git(other, 'push', '-q', 'origin', 'main')
  const stale = await post(worktree.id, 'push', { force: true })
  expect(stale.status).toBe(409)
  expect(stale.body).toEqual({ error: 'push_lease_stale', message: expect.stringMatching(/^fork's copy/) })
})

test('Push to… pushes to the chosen remote and keeps it as the branch’s push remote', async () => {
  const { repo, origin, upstream, worktree } = await setup()

  const res = await post(worktree.id, 'push', { remote: 'upstream' })

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ remote: 'upstream', upstream: 'upstream/main', ahead: 0 })
  expect(git(repo, 'config', 'branch.main.pushRemote')).toBe('upstream')
  await commit(repo, 'mine.txt')
  expect(await status(worktree.id)).toMatchObject({ remote: 'upstream', ahead: 1 })
  expect((await post(worktree.id, 'push')).status).toBe(200)
  expect(git(upstream, 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'HEAD'))
  expect(has(origin, 'main')).toBe(false)
})

test('Push to… refuses a remote the repo doesn’t have, and changes nothing', async () => {
  const { repo, worktree } = await setup()

  for (const remote of ['nowhere', '--mirror']) {
    const res = await post(worktree.id, 'push', { remote })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'bad_remote', message: expect.stringContaining(remote) })
  }
  expect(git(repo, 'config', '--get-regexp', '^branch\\.main\\.')).not.toMatch(/pushremote/)
})

test('Push to… a remote that refuses the push leaves the branch’s push remote as it was', async () => {
  const { repo, upstream, worktree } = await setup()
  const other = await otherClone(upstream)
  await commit(other, 'theirs.txt')
  git(other, 'push', '-q', 'origin', 'main')
  await commit(repo, 'mine.txt')

  const res = await post(worktree.id, 'push', { remote: 'upstream' })

  expect([res.status, res.body.error]).toEqual([409, 'push_rejected'])
  expect(git(repo, 'config', '--get-regexp', '^branch\\.main\\.')).not.toMatch(/pushremote/)
  expect(await status(worktree.id)).toMatchObject({ remote: 'origin' })
})

test('pull fast-forwards from the push remote, and a branch it has no copy of names it', async () => {
  const { repo, fork, worktree } = await setup((repo) => git(repo, 'config', 'remote.pushDefault', 'fork'))

  const unpublished = await post(worktree.id, 'pull')
  expect(unpublished.status).toBe(409)
  expect(unpublished.body).toEqual({ error: 'no_upstream', message: 'fork has no copy of this branch yet. Publish it first.' })

  await post(worktree.id, 'push')
  const other = await otherClone(fork)
  await commit(other, 'theirs.txt')
  git(other, 'push', '-q', 'origin', 'main')

  const res = await post(worktree.id, 'pull')
  expect(res.status).toBe(200)
  expect(git(repo, 'log', '-1', '--format=%s')).toBe('Add theirs.txt')
  expect(res.body.status).toMatchObject({ upstream: 'fork/main', behind: 0 })
})

test('fetch brings in the push remote and the base remote, and Fetch all every remote, pruning', async () => {
  const { repo, origin, fork, upstream, worktree } = await setup((repo) => git(repo, 'config', 'remote.upstream.gh-resolved', 'base'))
  git(repo, 'push', '-q', 'fork', 'main', 'main:gone')
  git(repo, 'fetch', '-q', 'fork')
  for (const [name, bare] of Object.entries({ origin, fork, upstream })) {
    git(repo, 'push', '-q', name, 'main')
    const other = await otherClone(bare)
    await commit(other, 'theirs.txt')
    git(other, 'push', '-q', 'origin', 'main')
  }
  git(fork, 'branch', '-D', 'gone')
  const ref = (remote: string) => git(repo, 'rev-parse', `refs/remotes/${remote}/main`)
  const before = ref('fork')

  expect((await post(worktree.id, 'fetch')).status).toBe(200)
  expect(ref('origin')).toBe(git(origin, 'rev-parse', 'main'))
  expect(ref('upstream')).toBe(git(upstream, 'rev-parse', 'main'))
  expect(ref('fork')).toBe(before)

  expect((await post(worktree.id, 'fetch', { all: true })).status).toBe(200)
  expect(ref('fork')).toBe(git(fork, 'rev-parse', 'main'))
  expect(git(repo, 'for-each-ref', 'refs/remotes/fork/gone')).toBe('')
})

test('fetch fetches a push remote that’s also the base remote once, and skips a push remote the repo doesn’t have', async () => {
  const upstream = await bareRepo()
  const repo = await initRepo()
  git(repo, 'remote', 'add', 'upstream', upstream)
  git(repo, 'config', 'remote.upstream.gh-resolved', 'base')
  git(repo, 'push', '-q', 'upstream', 'main')
  svc = await bootService({ plugins: [changesPlugin()], env })
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const other = await otherClone(upstream)
  await commit(other, 'theirs.txt')
  git(other, 'push', '-q', 'origin', 'main')

  expect((await post(worktree.id, 'fetch')).status).toBe(200)
  expect(git(repo, 'rev-parse', 'refs/remotes/upstream/main')).toBe(git(upstream, 'rev-parse', 'main'))
})
