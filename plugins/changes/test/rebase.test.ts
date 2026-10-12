import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { changesPlugin, type ChangesPluginOptions } from '../src/server/plugin.ts'
import { bareRepo, commit, otherClone, pushTheirs } from './remote.ts'

let svc: TestService
afterEach(async () => svc?.close())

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
const post = (id: string, route: string, body?: unknown) => svc.post(`/v1/worktrees/${id}/changes/${route}`, body)
const subjects = (cwd: string) => git(cwd, 'log', '--format=%s').split('\n')

/** Runs a git command that stops on a conflict, which git exits non-zero for. */
const attempt = (cwd: string, ...args: string[]) => {
  try {
    git(cwd, ...args)
  } catch {}
}

/** Commits `text` to `file` from another clone and pushes it to origin's `branch`. */
async function pushTheirsTo(origin: string, branch: string, file: string, text: string) {
  const other = await otherClone(origin)
  if (branch !== 'main') git(other, 'checkout', '-q', branch)
  await commit(other, file, text)
  git(other, 'push', '-q', 'origin', branch)
}

test('pull with rebase replays this branch’s commits on top of origin’s', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await pushTheirs(origin, 'theirs.txt')
  await commit(repo, 'mine.txt')

  const res = await post(worktree.id, 'pull', { rebase: true })

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ branch: 'main', operation: null, conflicted: 0, ahead: 1, behind: 0 })
  expect(subjects(repo)).toEqual(['Add mine.txt', 'Add theirs.txt', 'init'])
})

test('rebase on the default branch fetches, then rebases onto origin’s copy of it', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'mine.txt')
  await pushTheirs(origin, 'theirs.txt')

  const res = await post(worktree.id, 'rebase')

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ branch: 'feature', operation: null })
  expect(subjects(worktree.path)).toEqual(['Add mine.txt', 'Add theirs.txt', 'init'])
  expect(git(worktree.path, 'rev-parse', 'HEAD~1')).toBe(git(origin, 'rev-parse', 'main'))
})

test('rebase on the default branch fetches and uses the base remote, not origin', async () => {
  const [origin, upstream] = [await bareRepo(), await bareRepo()]
  const { repo, project } = await setup(origin)
  git(repo, 'remote', 'add', 'upstream', upstream)
  git(repo, 'push', '-q', 'upstream', 'main')
  await svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'upstream' })
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'mine.txt')
  await pushTheirs(upstream, 'upstream.txt')
  await pushTheirs(origin, 'fork.txt')

  const res = await post(worktree.id, 'rebase')

  expect(res.status).toBe(200)
  expect(subjects(worktree.path)).toEqual(['Add mine.txt', 'Add upstream.txt', 'init'])
  expect(git(worktree.path, 'rev-parse', 'HEAD~1')).toBe(git(upstream, 'rev-parse', 'main'))
})

test('without an origin, rebase on the default branch uses the local one', async () => {
  const { repo, project } = await setup()
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'mine.txt')
  await commit(repo, 'theirs.txt')

  const res = await post(worktree.id, 'rebase')

  expect(res.status).toBe(200)
  expect(subjects(worktree.path)).toEqual(['Add mine.txt', 'Add theirs.txt', 'init'])
})

test('a rebase stops on a conflict, Continue finishes it once the file is resolved, and status follows', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'README.md', 'mine\n')
  await pushTheirs(origin, 'README.md', 'theirs\n')
  const events = await svc.events()

  const stopped = await post(worktree.id, 'rebase')

  expect(stopped.status).toBe(200)
  expect(stopped.body.status).toMatchObject({ branch: 'feature', operation: 'rebase', conflicted: 1 })
  await events.next((m) => m.channel === 'git:status' && (m.payload as { status: GitStatus }).status.operation === 'rebase')
  events.close()

  const early = await post(worktree.id, 'continue')
  expect(early.status).toBe(409)
  expect(early.body).toEqual({ error: 'rebase_conflict', message: expect.stringMatching(/Resolve/) })

  await writeFile(join(worktree.path, 'README.md'), 'both\n')
  expect((await post(worktree.id, 'stage', { paths: ['README.md'] })).status).toBe(204)
  const done = await post(worktree.id, 'continue')

  expect(done.status).toBe(200)
  expect(done.body.status).toMatchObject({ branch: 'feature', operation: null, conflicted: 0, dirty: false })
  expect(subjects(worktree.path)).toEqual(['Add README.md', 'Add README.md', 'init'])
  expect(git(worktree.path, 'show', 'HEAD:README.md')).toBe('both')
})

test('a rebase of several commits stops again at the next conflict', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await commit(repo, 'README.md', 'mine one\n')
  await commit(repo, 'README.md', 'mine two\n')
  await pushTheirs(origin, 'README.md', 'theirs\n')

  expect((await post(worktree.id, 'pull', { rebase: true })).body.status).toMatchObject({ operation: 'rebase', conflicted: 1 })
  await writeFile(join(repo, 'README.md'), 'resolved one\n')
  git(repo, 'add', 'README.md')

  const again = await post(worktree.id, 'continue')
  expect(again.status).toBe(200)
  expect(again.body.status).toMatchObject({ operation: 'rebase', conflicted: 1 })

  await writeFile(join(repo, 'README.md'), 'resolved two\n')
  git(repo, 'add', 'README.md')
  const done = await post(worktree.id, 'continue')
  expect(done.body.status).toMatchObject({ branch: 'main', operation: null, ahead: 2, behind: 0 })
  expect(git(repo, 'show', 'HEAD:README.md')).toBe('resolved two')
})

test('abort puts the branch back where it started', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await commit(repo, 'README.md', 'mine\n')
  const head = git(repo, 'rev-parse', 'HEAD')
  await pushTheirs(origin, 'README.md', 'theirs\n')
  await post(worktree.id, 'pull', { rebase: true })

  const res = await post(worktree.id, 'abort')

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ branch: 'main', operation: null, conflicted: 0, dirty: false, ahead: 1, behind: 1 })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
})

test('continue and abort refuse when nothing is in progress', async () => {
  const { worktree } = await setup()
  for (const route of ['continue', 'abort']) {
    const res = await post(worktree.id, route)
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'no_operation', message: 'No rebase, merge, cherry-pick or revert is in progress.' })
  }
})

test('a merge stopped on a conflict reads as one, and continue and abort act on it', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'README.md', 'side\n')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'README.md', 'main\n')
  const head = git(repo, 'rev-parse', 'HEAD')
  const merge = () => attempt(repo, 'merge', '-q', 'side')

  merge()
  expect(await status(worktree.id)).toMatchObject({ branch: 'main', operation: 'merge', conflicted: 1 })
  expect((await post(worktree.id, 'abort')).body.status).toMatchObject({ operation: null, conflicted: 0 })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)

  merge()
  await writeFile(join(repo, 'README.md'), 'both\n')
  git(repo, 'add', 'README.md')
  const done = await post(worktree.id, 'continue')
  expect(done.status).toBe(200)
  expect(done.body.status).toMatchObject({ operation: null, dirty: false })
  expect(git(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3)
})

test('a cherry-pick stopped on a conflict reads as one, and continue and abort act on it', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'README.md', 'side\n')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'notes.txt')
  await commit(repo, 'README.md', 'main\n')
  const head = git(repo, 'rev-parse', 'HEAD')

  attempt(repo, 'cherry-pick', 'side')
  expect(await status(worktree.id)).toMatchObject({ branch: 'main', operation: 'cherry-pick', conflicted: 1 })
  expect((await post(worktree.id, 'continue')).body).toMatchObject({ error: 'rebase_conflict' })
  expect((await post(worktree.id, 'abort')).body.status).toMatchObject({ operation: null, conflicted: 0 })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)

  attempt(repo, 'cherry-pick', 'side')
  await writeFile(join(repo, 'README.md'), 'both\n')
  git(repo, 'add', 'README.md')
  const done = await post(worktree.id, 'continue')
  expect(done.status).toBe(200)
  expect(done.body.status).toMatchObject({ operation: null, dirty: false })
  expect(git(repo, 'rev-parse', 'HEAD~1')).toBe(head)
  expect(git(repo, 'show', 'HEAD:README.md')).toBe('both')
})

test('a cherry-pick the resolution left empty says so, and Skip moves past it', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'README.md', 'side\n')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'README.md', 'main\n')
  const head = git(repo, 'rev-parse', 'HEAD')
  attempt(repo, 'cherry-pick', 'side')
  await writeFile(join(repo, 'README.md'), 'main\n')
  git(repo, 'add', 'README.md')

  const empty = await post(worktree.id, 'continue')
  expect(empty.status).toBe(409)
  expect(empty.body).toEqual({ error: 'rebase_empty', message: expect.stringMatching(/Skip/) })

  const skipped = await post(worktree.id, 'skip')
  expect(skipped.status).toBe(200)
  expect(skipped.body.status).toMatchObject({ operation: null, dirty: false })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
})

test('a revert the resolution left empty says so, and Skip moves past it', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'README.md', 'one\n')
  await commit(repo, 'README.md', 'two\n')
  const head = git(repo, 'rev-parse', 'HEAD')
  attempt(repo, 'revert', '--no-edit', 'HEAD~1')
  await writeFile(join(repo, 'README.md'), 'two\n')
  git(repo, 'add', 'README.md')

  const empty = await post(worktree.id, 'continue')
  expect(empty.status).toBe(409)
  expect(empty.body).toEqual({ error: 'rebase_empty', message: expect.stringMatching(/Skip/) })

  const skipped = await post(worktree.id, 'skip')
  expect(skipped.status).toBe(200)
  expect(skipped.body.status).toMatchObject({ operation: null, dirty: false })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
})

test('a revert stopped on a conflict reads as one, and continue and abort act on it', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'README.md', 'one\n')
  await commit(repo, 'README.md', 'two\n')
  const head = git(repo, 'rev-parse', 'HEAD')

  attempt(repo, 'revert', '--no-edit', 'HEAD~1')
  expect(await status(worktree.id)).toMatchObject({ branch: 'main', operation: 'revert', conflicted: 1 })
  expect((await post(worktree.id, 'abort')).body.status).toMatchObject({ operation: null, conflicted: 0 })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)

  attempt(repo, 'revert', '--no-edit', 'HEAD~1')
  await writeFile(join(repo, 'README.md'), 'reverted\n')
  git(repo, 'add', 'README.md')
  const done = await post(worktree.id, 'continue')
  expect(done.status).toBe(200)
  expect(done.body.status).toMatchObject({ operation: null, dirty: false })
  expect(subjects(repo)[0]).toBe('Revert "Add README.md"')
})

test('the conflicts pull with rebase and rebase on the default branch stop on carry the base in their markers', async () => {
  const origin = await bareRepo()
  const { repo, project, worktree } = await setup(origin)
  const feature = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(repo, 'README.md', 'mine\n')
  await commit(feature.path, 'README.md', 'feature\n')
  await pushTheirs(origin, 'README.md', 'theirs\n')

  expect((await post(worktree.id, 'pull', { rebase: true })).body.status).toMatchObject({ operation: 'rebase', conflicted: 1 })
  expect((await post(feature.id, 'rebase')).body.status).toMatchObject({ operation: 'rebase', conflicted: 1 })

  for (const cwd of [repo, feature.path]) {
    expect(await readFile(join(cwd, 'README.md'), 'utf8')).toMatch(/^\|{7} .*\n# test\n=======$/m)
  }
})

test('a rebase refuses a tree with uncommitted changes', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await commit(repo, 'mine.txt')
  await pushTheirs(origin, 'theirs.txt')
  await writeFile(join(repo, 'README.md'), 'edited\n')
  const head = git(repo, 'rev-parse', 'HEAD')

  const pulled = await post(worktree.id, 'pull', { rebase: true })
  expect(pulled.status).toBe(409)
  expect(pulled.body).toEqual({ error: 'rebase_dirty', message: 'Commit or discard your changes first, then pull.' })
  const rebased = await post(worktree.id, 'rebase')
  expect(rebased.status).toBe(409)
  expect(rebased.body).toEqual({ error: 'rebase_dirty', message: 'Commit or discard your changes first, then rebase.' })
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
})

test('while a rebase is in progress, pull, rebase and discard are refused, saying to continue or abort first', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  await commit(repo, 'README.md', 'mine\n')
  await pushTheirs(origin, 'README.md', 'theirs\n')
  await writeFile(join(repo, 'notes.txt'), 'kept\n')
  expect((await post(worktree.id, 'pull', { rebase: true })).body.status).toMatchObject({ operation: 'rebase' })

  for (const res of [
    await post(worktree.id, 'pull'),
    await post(worktree.id, 'pull', { rebase: true }),
    await post(worktree.id, 'rebase'),
    await post(worktree.id, 'discard', { paths: ['notes.txt'] }),
    await post(worktree.id, 'discard-all'),
  ]) {
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'operation_in_progress', message: 'A rebase is in progress. Continue or abort it first.' })
  }
  expect(git(repo, 'status', '--porcelain', 'notes.txt')).toBe('?? notes.txt')
  expect((await status(worktree.id)).operation).toBe('rebase')
})

test('a continue whose resolved commit turns out empty says so, and Skip moves past it', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  git(repo, 'config', 'rebase.backend', 'apply')
  await commit(repo, 'README.md', 'mine\n')
  await commit(repo, 'other.txt')
  await pushTheirs(origin, 'README.md', 'theirs\n')
  expect((await post(worktree.id, 'pull', { rebase: true })).body.status).toMatchObject({ operation: 'rebase', conflicted: 1 })
  await writeFile(join(repo, 'README.md'), 'theirs\n')
  git(repo, 'add', 'README.md')

  const empty = await post(worktree.id, 'continue')
  expect(empty.status).toBe(409)
  expect(empty.body).toEqual({ error: 'rebase_empty', message: expect.stringMatching(/Skip/) })

  const skipped = await post(worktree.id, 'skip')
  expect(skipped.status).toBe(200)
  expect(skipped.body.status).toMatchObject({ operation: null, ahead: 1, behind: 0 })
  expect(subjects(repo)).toEqual(['Add other.txt', 'Add README.md', 'init'])
})

test('skip refuses when no rebase is in progress', async () => {
  const { worktree } = await setup()
  expect((await post(worktree.id, 'skip')).body).toMatchObject({ error: 'no_operation' })
})

test('a git am stopped partway isn’t read as a rebase', async () => {
  const { repo, worktree } = await setup()
  await mkdir(join(repo, '.git', 'rebase-apply'))
  await writeFile(join(repo, '.git', 'rebase-apply', 'applying'), '')
  expect((await status(worktree.id)).operation).toBeNull()
})

test('rebase asks first while something is working in the worktree, and goes ahead when forced', async () => {
  const { repo, project } = await setup(undefined, { busy: [() => 'A workflow run is working in this worktree.'] })
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(repo, 'theirs.txt')

  const refused = await post(worktree.id, 'rebase')
  expect(refused.status).toBe(409)
  expect(refused.body).toEqual({ error: 'worktree_busy', message: 'A workflow run is working in this worktree.' })

  expect((await post(worktree.id, 'rebase', { force: true })).status).toBe(200)
  expect(subjects(worktree.path)[0]).toBe('Add theirs.txt')
})

test('an archived worktree refuses to rebase, continue or abort', async () => {
  const { project } = await setup()
  const worktree = await createWorktree(svc, project, { name: 'old', base: 'main' })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(200)

  for (const route of ['rebase', 'continue', 'abort']) {
    expect((await post(worktree.id, route)).body).toMatchObject({ error: 'worktree_unavailable' })
  }
})

test('force push replaces origin’s copy of the branch, with a lease', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'mine.txt')
  expect((await post(worktree.id, 'push')).status).toBe(200)
  git(worktree.path, 'commit', '-q', '--amend', '-m', 'Reworded')

  expect((await post(worktree.id, 'push')).body).toMatchObject({ error: 'push_rejected' })
  const res = await post(worktree.id, 'push', { force: true })

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ upstream: 'origin/feature', ahead: 0, behind: 0 })
  expect(git(origin, 'log', '-1', '--format=%s', 'feature')).toBe('Reworded')
})

test('a push refused after a rebase suggests Force push, not pulling the old commits back in', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'mine.txt')
  expect((await post(worktree.id, 'push')).status).toBe(200)
  await pushTheirs(origin, 'theirs.txt')
  expect((await post(worktree.id, 'rebase')).status).toBe(200)

  const res = await post(worktree.id, 'push')

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'push_rejected', message: expect.stringMatching(/rewritten.*Force push/) })
  expect(res.body.message).not.toMatch(/Pull/)
})

test('a force push is refused when origin moved since the last fetch, and says to fetch first', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'mine.txt')
  await post(worktree.id, 'push')
  await pushTheirsTo(origin, 'feature', 'theirs.txt', 'theirs\n')
  git(worktree.path, 'commit', '-q', '--amend', '-m', 'Reworded')

  const res = await post(worktree.id, 'push', { force: true })

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'push_lease_stale', message: expect.stringMatching(/fetch first/i) })
  expect(git(origin, 'log', '-1', '--format=%s', 'feature')).toBe('Add theirs.txt')
})
