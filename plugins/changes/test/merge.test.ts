import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { changesPlugin } from '../src/server/plugin.ts'
import { bareRepo, commit, otherClone, pushTheirs } from './remote.ts'

let svc: TestService
afterEach(async () => svc?.close())

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }

async function setup(origin?: string) {
  svc = await bootService({ plugins: [changesPlugin()], env })
  const repo = await initRepo({ origin })
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  if (origin) git(repo, 'push', '-q', '-u', 'origin', 'main')
  const feature = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  return { repo, project, worktree, feature }
}

const post = (id: string, route: string, body?: unknown) => svc.post(`/v1/worktrees/${id}/changes/${route}`, body)
const subjects = (cwd: string) => git(cwd, 'log', '--format=%s').split('\n')

test('merge <default> fetches, then merges origin’s copy of it with git’s own message', async () => {
  const origin = await bareRepo()
  const { feature } = await setup(origin)
  await commit(feature.path, 'mine.txt')
  await pushTheirs(origin, 'theirs.txt')

  const res = await post(feature.id, 'merge')

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ branch: 'feature', operation: null, conflicted: 0, dirty: false })
  expect(subjects(feature.path)[0]).toBe("Merge remote-tracking branch 'origin/main' into feature")
  expect(git(feature.path, 'rev-parse', 'HEAD^2')).toBe(git(origin, 'rev-parse', 'main'))
})

test('merge <default> fetches and uses the base remote, not origin', async () => {
  const [origin, upstream] = [await bareRepo(), await bareRepo()]
  const { repo, project, feature } = await setup(origin)
  git(repo, 'remote', 'add', 'upstream', upstream)
  git(repo, 'push', '-q', 'upstream', 'main')
  await svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'upstream' })
  await commit(feature.path, 'mine.txt')
  await pushTheirs(upstream, 'upstream.txt')
  await pushTheirs(origin, 'fork.txt')

  const res = await post(feature.id, 'merge')

  expect(res.status).toBe(200)
  expect(git(feature.path, 'rev-parse', 'HEAD^2')).toBe(git(upstream, 'rev-parse', 'main'))
})

test('without an origin, merge <default> merges the local one', async () => {
  const { repo, feature } = await setup()
  await commit(feature.path, 'mine.txt')
  await commit(repo, 'theirs.txt')

  const res = await post(feature.id, 'merge')

  expect(res.status).toBe(200)
  expect(subjects(feature.path)[0]).toBe("Merge branch 'main' into feature")
})

test('a merge stops on a conflict as a merge in progress, with the base in its markers', async () => {
  const origin = await bareRepo()
  const { feature } = await setup(origin)
  await commit(feature.path, 'README.md', 'mine\n')
  await pushTheirs(origin, 'README.md', 'theirs\n')

  const stopped = await post(feature.id, 'merge')

  expect(stopped.status).toBe(200)
  expect(stopped.body.status).toMatchObject({ branch: 'feature', operation: 'merge', conflicted: 1 })
  expect(await readFile(join(feature.path, 'README.md'), 'utf8')).toMatch(/^\|{7} .*\n# test\n=======$/m)

  await writeFile(join(feature.path, 'README.md'), 'both\n')
  await post(feature.id, 'stage', { paths: ['README.md'] })
  const done = await post(feature.id, 'continue')
  expect(done.body.status).toMatchObject({ operation: null, dirty: false })
  expect(subjects(feature.path)[0]).toBe("Merge remote-tracking branch 'origin/main' into feature")
})

test('a merge refuses a tree with uncommitted changes, or one already mid-operation', async () => {
  const origin = await bareRepo()
  const { feature } = await setup(origin)
  await commit(feature.path, 'README.md', 'mine\n')
  await pushTheirs(origin, 'README.md', 'theirs\n')
  await writeFile(join(feature.path, 'README.md'), 'edited\n')

  const dirty = await post(feature.id, 'merge')
  expect(dirty.status).toBe(409)
  expect(dirty.body).toEqual({ error: 'rebase_dirty', message: 'Commit or discard your changes first, then merge.' })

  git(feature.path, 'checkout', '--', 'README.md')
  expect((await post(feature.id, 'merge')).body.status).toMatchObject({ operation: 'merge' })
  const again = await post(feature.id, 'merge')
  expect(again.status).toBe(409)
  expect(again.body).toEqual({ error: 'operation_in_progress', message: 'A merge is in progress. Continue or abort it first.' })
})

test('rebase and merge take another base branch, such as a pull request’s', async () => {
  const origin = await bareRepo()
  const { repo, project } = await setup(origin)
  git(repo, 'checkout', '-q', '-b', 'release')
  git(repo, 'push', '-q', 'origin', 'release')
  git(repo, 'checkout', '-q', 'main')
  const other = await otherClone(origin)
  git(other, 'checkout', '-q', 'release')
  await commit(other, 'release.txt')
  git(other, 'push', '-q', 'origin', 'release')
  const rebasing = await createWorktree(svc, project, { name: 'rebasing', base: 'main' })
  const merging = await createWorktree(svc, project, { name: 'merging', base: 'main' })
  await commit(rebasing.path, 'mine.txt')
  await commit(merging.path, 'mine.txt')

  expect((await post(rebasing.id, 'rebase', { base: 'release' })).status).toBe(200)
  expect(subjects(rebasing.path)).toEqual(['Add mine.txt', 'Add release.txt', 'init'])
  expect((await post(merging.id, 'merge', { base: 'release' })).status).toBe(200)
  expect(subjects(merging.path)[0]).toBe("Merge remote-tracking branch 'origin/release' into merging")

  const unsafe = await post(merging.id, 'merge', { base: '--upload-pack=x' })
  expect(unsafe.status).toBe(400)
})
