import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { CommitLog } from '../src/contract/changes.ts'
import { changesPlugin } from '../src/server/plugin.ts'
import { bareRepo, commit } from './remote.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup(origin?: string) {
  svc = await bootService({ plugins: [changesPlugin()], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
  const repo = await initRepo({ origin })
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, worktree }
}

const log = async (id: string, query = '') => {
  const res = await svc.get(`/v1/worktrees/${id}/changes/log${query}`)
  if (res.status !== 200) throw new Error(JSON.stringify(res.body))
  return res.body as CommitLog
}

test('commits come newest first with their author, time and subject', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'a.txt')
  const page = await log(worktree.id)
  expect(page.head).toBe(git(repo, 'rev-parse', 'HEAD'))
  expect(page.more).toBe(false)
  expect(page.commits.map((c) => c.subject)).toEqual(['Add a.txt', 'init'])
  expect(page.commits[0]).toMatchObject({ sha: page.head, parents: [git(repo, 'rev-parse', 'HEAD~1')], author: 'Test' })
  expect(Math.abs(page.commits[0]!.at - Date.now())).toBeLessThan(60_000)
  expect(page.commits[1]!.parents).toEqual([])
})

test('pages count from the pinned head, so a commit landing between pages shifts nothing', async () => {
  const { repo, worktree } = await setup()
  for (const file of ['a', 'b', 'c', 'd']) await commit(repo, `${file}.txt`)
  const first = await log(worktree.id, '?limit=2')
  expect(first.commits.map((c) => c.subject)).toEqual(['Add d.txt', 'Add c.txt'])
  expect(first.more).toBe(true)

  await commit(repo, 'e.txt')
  const second = await log(worktree.id, `?head=${first.head}&skip=2&limit=2`)
  expect(second.head).toBe(first.head)
  expect(second.commits.map((c) => c.subject)).toEqual(['Add b.txt', 'Add a.txt'])
  expect(second.more).toBe(true)
  const last = await log(worktree.id, `?head=${first.head}&skip=4&limit=2`)
  expect(last.commits.map((c) => c.subject)).toEqual(['init'])
  expect(last.more).toBe(false)

  const fresh = await log(worktree.id, '?limit=2')
  expect(fresh.head).toBe(git(repo, 'rev-parse', 'HEAD'))
  expect(fresh.commits[0]!.subject).toBe('Add e.txt')
})

test("a branch's own commits are off base and unpushed until origin has them", async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'checkout', '-q', '-b', 'feature')
  await commit(repo, 'one.txt')
  await commit(repo, 'two.txt')

  const unpublished = await log(worktree.id)
  expect(unpublished.base).toBe('main')
  expect(unpublished.commits.map(({ subject, onBase, pushed }) => ({ subject, onBase, pushed }))).toEqual([
    { subject: 'Add two.txt', onBase: false, pushed: false },
    { subject: 'Add one.txt', onBase: false, pushed: false },
    { subject: 'init', onBase: true, pushed: true },
  ])

  git(repo, 'push', '-q', 'origin', 'feature')
  await commit(repo, 'three.txt')
  expect((await log(worktree.id)).commits.map(({ subject, onBase, pushed }) => ({ subject, onBase, pushed }))).toEqual([
    { subject: 'Add three.txt', onBase: false, pushed: false },
    { subject: 'Add two.txt', onBase: false, pushed: true },
    { subject: 'Add one.txt', onBase: false, pushed: true },
    { subject: 'init', onBase: true, pushed: true },
  ])
})

test('pushed reads the branch’s push remote, and with a push remote the repo lacks nothing says whether it is pushed', async () => {
  const [origin, fork] = [await bareRepo(), await bareRepo()]
  const { repo, worktree } = await setup(origin)
  git(repo, 'remote', 'add', 'fork', fork)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'checkout', '-q', '-b', 'feature')
  git(repo, 'config', 'branch.feature.pushRemote', 'fork')
  await commit(repo, 'one.txt')
  git(repo, 'push', '-q', 'origin', 'feature')
  await commit(repo, 'two.txt')
  git(repo, 'push', '-q', 'fork', 'HEAD:feature')
  git(repo, 'fetch', '-q', 'fork')

  const page = await log(worktree.id)
  expect(page.pushRemote).toBe('fork')
  expect(page.commits.map(({ subject, pushed }) => ({ subject, pushed }))).toEqual([
    { subject: 'Add two.txt', pushed: true },
    { subject: 'Add one.txt', pushed: true },
    { subject: 'init', pushed: true },
  ])
  git(repo, 'push', '-q', 'fork', '--delete', 'feature')
  git(repo, 'fetch', '-q', '--prune', 'fork')
  expect((await log(worktree.id)).commits.map((c) => c.pushed)).toEqual([false, false, false])

  git(repo, 'config', 'branch.feature.pushRemote', 'gone')
  const missing = await log(worktree.id)
  expect(missing.pushRemote).toBeNull()
  expect(missing.commits.map((c) => c.pushed)).toEqual([null, null, null])
})

test("onBase reads origin's copy of the default branch rather than the local one", async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  git(repo, 'push', '-q', 'origin', 'main')
  await commit(repo, 'local.txt')
  expect((await log(worktree.id)).commits.map(({ subject, onBase }) => ({ subject, onBase }))).toEqual([
    { subject: 'Add local.txt', onBase: false },
    { subject: 'init', onBase: true },
  ])
})

test('without an origin, onBase reads the local default branch and nothing says whether it is pushed', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'checkout', '-q', '-b', 'feature')
  await commit(repo, 'mine.txt')
  expect((await log(worktree.id)).commits.map(({ subject, onBase, pushed }) => ({ subject, onBase, pushed }))).toEqual([
    { subject: 'Add mine.txt', onBase: false, pushed: null },
    { subject: 'init', onBase: true, pushed: null },
  ])
})

test('a commit any origin branch has counts as pushed, as on a branch cut from a pushed feature branch', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'checkout', '-q', '-b', 'feature')
  await commit(repo, 'one.txt')
  git(repo, 'push', '-q', 'origin', 'feature')
  git(repo, 'checkout', '-q', '-b', 'follow-up')
  await commit(repo, 'two.txt')
  expect((await log(worktree.id)).commits.map(({ subject, pushed }) => ({ subject, pushed }))).toEqual([
    { subject: 'Add two.txt', pushed: false },
    { subject: 'Add one.txt', pushed: true },
    { subject: 'init', pushed: true },
  ])
})

test('an origin that has never been fetched leaves every commit unpushed', async () => {
  const origin = await bareRepo()
  const { worktree } = await setup(origin)
  expect((await log(worktree.id)).commits.map(({ subject, pushed }) => ({ subject, pushed }))).toEqual([{ subject: 'init', pushed: false }])
})

test('refs name local branches, every remote’s branches and tags, and nothing else', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'remote', 'set-head', 'origin', 'main')
  git(repo, 'tag', 'v1')
  git(repo, 'update-ref', 'refs/remotes/upstream/main', 'HEAD')
  git(repo, 'symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/main')
  git(repo, 'update-ref', 'refs/notes/commits', 'HEAD')
  git(repo, 'checkout', '-q', '-b', 'feature')
  await commit(repo, 'a.txt')

  const [tip, root] = (await log(worktree.id)).commits
  expect(tip!.refs).toEqual(['refs/heads/feature'])
  expect(root!.refs).toEqual(['refs/heads/main', 'refs/remotes/origin/main', 'refs/remotes/upstream/main', 'refs/tags/v1'])
})

test('a merge commit lists both parents', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'side.txt')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'main.txt')
  git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge side', 'side')

  const [merge] = (await log(worktree.id)).commits
  expect(merge!.subject).toBe('Merge side')
  expect(merge!.parents).toEqual([git(repo, 'rev-parse', 'HEAD^1'), git(repo, 'rev-parse', 'HEAD^2')])
})

test('a head that is not a commit SHA is refused', async () => {
  const { repo, worktree } = await setup()
  const url = (head: string) => `/v1/worktrees/${worktree.id}/changes/log?head=${encodeURIComponent(head)}`
  expect((await svc.get(url('--all'))).body).toMatchObject({ error: 'bad_sha' })
  expect((await svc.get(url('main'))).status).toBe(400)
  expect((await svc.get(url('0123456789abcdef'))).body).toMatchObject({ error: 'unknown_commit' })
  const tree = git(repo, 'rev-parse', 'HEAD^{tree}')
  expect((await svc.get(url(tree))).status).toBe(404)
  const short = git(repo, 'rev-parse', '--short', 'HEAD')
  expect((await log(worktree.id, `?head=${short}`)).head).toBe(git(repo, 'rev-parse', 'HEAD'))
})
