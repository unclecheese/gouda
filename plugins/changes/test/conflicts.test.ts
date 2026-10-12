import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { Conflicts } from '../src/contract/changes.ts'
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

const post = (id: string, route: string, body?: unknown) => svc.post(`/v1/worktrees/${id}/changes/${route}`, body)
const conflicts = async (id: string) => (await svc.get(`/v1/worktrees/${id}/changes/conflicts`)).body as Conflicts
const read = (cwd: string, file = 'README.md') => readFile(join(cwd, file), 'utf8')
const porcelain = (cwd: string) => git(cwd, 'status', '--porcelain')

/** Runs a git command that stops on a conflict, which git exits non-zero for. */
const attempt = (cwd: string, ...args: string[]) => {
  try {
    git(cwd, ...args)
  } catch {}
}

/** A `side` branch and main each changing README.md, from main. */
async function diverge(repo: string) {
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'README.md', 'side\n')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'README.md', 'main\n')
}

test('a merge names the current branch as ours and the merged branch as theirs', async () => {
  const { repo, worktree } = await setup()
  await diverge(repo)
  attempt(repo, 'merge', '-q', 'side')

  expect(await conflicts(worktree.id)).toEqual({
    operation: 'merge',
    sides: { ours: { label: 'main', sha: git(repo, 'rev-parse', 'HEAD') }, theirs: { label: 'side', sha: git(repo, 'rev-parse', 'side') } },
    files: [{ path: 'README.md', kind: 'both-modified', binary: false, markers: 1, line: 1 }],
    stash: null,
  })
})

test('a rebase names what it replays onto as ours and your commit as theirs', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'README.md', 'mine\n')
  const mine = git(worktree.path, 'rev-parse', 'HEAD')
  await pushTheirs(origin, 'README.md', 'theirs\n')
  expect((await post(worktree.id, 'rebase')).body.status).toMatchObject({ operation: 'rebase', conflicted: 1 })

  const { operation, sides } = await conflicts(worktree.id)
  expect(operation).toBe('rebase')
  expect(sides).toEqual({
    ours: { label: 'origin/main', sha: git(origin, 'rev-parse', 'main') },
    theirs: { label: `Your commit ${mine.slice(0, 7)} Add README.md`, sha: mine },
  })
})

test('a cherry-pick and a revert name the commit they bring in', async () => {
  const { repo, worktree } = await setup()
  await diverge(repo)
  const picked = git(repo, 'rev-parse', 'side')
  attempt(repo, 'cherry-pick', 'side')
  expect((await conflicts(worktree.id)).sides).toEqual({
    ours: { label: 'main', sha: git(repo, 'rev-parse', 'HEAD') },
    theirs: { label: `Picked commit ${picked.slice(0, 7)} Add README.md`, sha: picked },
  })
  git(repo, 'cherry-pick', '--abort')

  await commit(repo, 'README.md', 'again\n')
  const reverted = git(repo, 'rev-parse', 'HEAD~1')
  attempt(repo, 'revert', '--no-edit', 'HEAD~1')
  expect((await conflicts(worktree.id)).sides.theirs).toEqual({ label: `Revert of ${reverted.slice(0, 7)} Add README.md`, sha: reverted })
})

/** A stash of README.md popped onto a commit that changes it too, leaving it conflicted with no operation. */
async function poppedStash() {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'README.md'), '# stashed\n')
  const sha = (await post(worktree.id, 'stash')).body.sha as string
  await writeFile(join(repo, 'README.md'), '# committed\n')
  git(repo, 'commit', '-qam', 'Clash')
  expect((await post(worktree.id, `stashes/${sha}/pop`)).body).toMatchObject({ conflicted: true })
  return { repo, worktree }
}

test('a stash pop that conflicts names the branch as ours and the stashed changes as theirs', async () => {
  const { repo, worktree } = await poppedStash()

  expect(await conflicts(worktree.id)).toEqual({
    operation: null,
    sides: { ours: { label: 'main', sha: git(repo, 'rev-parse', 'HEAD') }, theirs: { label: 'Stashed changes' } },
    files: [{ path: 'README.md', kind: 'both-modified', binary: false, markers: 1, line: 1 }],
    stash: git(repo, 'rev-parse', 'stash@{0}'),
  })
})

test('a stash popped from a terminal that conflicts names the stash it kept, and other conflicts name none', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'README.md'), '# stashed\n')
  git(repo, 'stash', 'push', '-q')
  await writeFile(join(repo, 'notes.txt'), 'notes\n')
  git(repo, 'stash', 'push', '-q', '--include-untracked')
  await writeFile(join(repo, 'README.md'), '# committed\n')
  git(repo, 'commit', '-qam', 'Clash')
  attempt(repo, 'stash', 'pop', '-q', 'stash@{1}')

  expect((await conflicts(worktree.id)).stash).toBe(git(repo, 'rev-parse', 'stash@{1}'))

  git(repo, 'reset', '-q', '--hard')
  await diverge(repo)
  attempt(repo, 'merge', '-q', 'side')
  expect((await conflicts(worktree.id)).stash).toBeNull()
})

test('after a stash pop, taking theirs keeps the stashed work, and restart labels the branch and the stash', async () => {
  const { repo, worktree } = await poppedStash()

  expect((await post(worktree.id, 'conflicts/restart', { path: 'README.md' })).status).toBe(200)
  const restarted = await read(repo)
  expect(restarted).toMatch(/^<<<<<<< main$/m)
  expect(restarted).toMatch(/^>>>>>>> Stashed changes$/m)

  expect((await post(worktree.id, 'conflicts/take', { path: 'README.md', side: 'theirs' })).status).toBe(200)
  expect(await read(repo)).toBe('# stashed\n')
})

test('after a stash pop, keeping a side and marking the file resolved both leave it staged', async () => {
  const { repo, worktree } = await poppedStash()
  expect((await post(worktree.id, 'conflicts/take', { path: 'README.md', side: 'theirs' })).status).toBe(200)
  const taken = porcelain(repo)

  git(repo, 'reset', '-q', '--hard')
  attempt(repo, 'stash', 'pop', '-q')
  expect(porcelain(repo)).toBe('UU README.md')
  await writeFile(join(repo, 'README.md'), '# stashed\n')
  expect((await post(worktree.id, 'stage', { paths: ['README.md'] })).status).toBe(204)

  expect(taken).toBe('M  README.md')
  expect(porcelain(repo)).toBe(taken)
})

test('a rebase past its first commit names ours as what it replays onto plus the commits replayed so far', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'README.md', 'mine 1\n')
  await commit(worktree.path, 'a.txt', 'mine a\n')
  await pushTheirs(origin, 'README.md', 'theirs\n')
  const other = await otherClone(origin)
  await commit(other, 'a.txt', 'theirs a\n')
  git(other, 'push', '-q', 'origin', 'main')
  expect((await post(worktree.id, 'rebase')).body.status).toMatchObject({ operation: 'rebase', conflicted: 1 })
  const onto = git(origin, 'rev-parse', 'main')
  expect((await conflicts(worktree.id)).sides.ours).toEqual({ label: 'origin/main', sha: onto })

  await post(worktree.id, 'conflicts/take', { path: 'README.md', side: 'theirs' })
  expect((await post(worktree.id, 'continue')).body.status).toMatchObject({ operation: 'rebase', conflicted: 1 })

  const head = git(worktree.path, 'rev-parse', 'HEAD')
  expect(head).not.toBe(onto)
  expect((await conflicts(worktree.id)).sides.ours).toEqual({ label: 'origin/main + 1 replayed commit', sha: head })
})

test('nothing conflicted lists no files', async () => {
  const { worktree } = await setup()
  expect(await conflicts(worktree.id)).toMatchObject({ operation: null, files: [] })
})

test('take ours during a rebase keeps what it replays onto, and stages it', async () => {
  const origin = await bareRepo()
  const { project } = await setup(origin)
  const worktree = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await commit(worktree.path, 'README.md', 'mine\n')
  await pushTheirs(origin, 'README.md', 'theirs\n')
  await post(worktree.id, 'rebase')

  const res = await post(worktree.id, 'conflicts/take', { path: 'README.md', side: 'ours' })

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ operation: 'rebase', conflicted: 0 })
  expect(await read(worktree.path)).toBe('theirs\n')
  expect(git(worktree.path, 'show', ':README.md')).toBe('theirs')
})

test('take theirs during a merge keeps the merged branch’s copy', async () => {
  const { repo, worktree } = await setup()
  await diverge(repo)
  attempt(repo, 'merge', '-q', 'side')

  expect((await post(worktree.id, 'conflicts/take', { path: 'README.md', side: 'theirs' })).status).toBe(200)
  expect(await read(repo)).toBe('side\n')
  expect(porcelain(repo)).toBe('M  README.md')
})

test('a delete/modify conflict resolves by keeping the change or the deletion', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'gone.txt', 'base\n')
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'gone.txt', 'changed\n')
  git(repo, 'checkout', '-q', 'main')
  git(repo, 'rm', '-q', 'gone.txt')
  git(repo, 'commit', '-qm', 'Remove gone.txt')
  attempt(repo, 'merge', '-q', 'side')

  expect((await conflicts(worktree.id)).files).toEqual([{ path: 'gone.txt', kind: 'deleted-by-us', binary: false, markers: 0, line: null }])
  expect((await post(worktree.id, 'conflicts/take', { path: 'gone.txt', side: 'theirs' })).status).toBe(200)
  expect(await read(repo, 'gone.txt')).toBe('changed\n')
  expect(porcelain(repo)).toBe('A  gone.txt')

  git(repo, 'merge', '--abort')
  attempt(repo, 'merge', '-q', 'side')
  expect((await post(worktree.id, 'conflicts/take', { path: 'gone.txt', side: 'ours' })).status).toBe(200)
  expect(porcelain(repo)).toBe('')
  expect(git(repo, 'ls-files', 'gone.txt')).toBe('')
})

test('a conflicted symlink is resolved by keeping a side, never merged through the link', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'target.txt'), 'line\n<<<<<<< x\na\n=======\nb\n>>>>>>> y\n')
  git(repo, 'add', 'target.txt')
  git(repo, 'commit', '-qm', 'Add target')
  await symlink('nowhere', join(repo, 'link'))
  git(repo, 'add', 'link')
  git(repo, 'commit', '-qm', 'Add link')
  git(repo, 'checkout', '-q', '-b', 'side')
  await rm(join(repo, 'link'))
  await symlink('elsewhere', join(repo, 'link'))
  git(repo, 'commit', '-qam', 'Point link elsewhere')
  git(repo, 'checkout', '-q', 'main')
  await rm(join(repo, 'link'))
  await symlink('target.txt', join(repo, 'link'))
  git(repo, 'commit', '-qam', 'Point link at target')
  attempt(repo, 'merge', '-q', 'side')

  expect((await conflicts(worktree.id)).files).toEqual([{ path: 'link', kind: 'both-modified', binary: false, link: true, markers: 0, line: null }])
  const restart = await post(worktree.id, 'conflicts/restart', { path: 'link' })
  expect([restart.status, restart.body.error]).toEqual([400, 'whole_file_only'])
  expect(await read(repo, 'target.txt')).toBe('line\n<<<<<<< x\na\n=======\nb\n>>>>>>> y\n')
  expect((await post(worktree.id, 'stage', { paths: ['link'] })).status).toBe(204)
  expect(await readlink(join(repo, 'link'))).toBe('target.txt')
})

test('a binary conflict reads as binary, with no markers, and take resolves it', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'logo.png', 'base\0')
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'logo.png', 'side\0')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'logo.png', 'main\0')
  attempt(repo, 'merge', '-q', 'side')

  expect((await conflicts(worktree.id)).files).toEqual([{ path: 'logo.png', kind: 'both-modified', binary: true, markers: 0, line: null }])
  expect((await post(worktree.id, 'conflicts/restart', { path: 'logo.png' })).body).toMatchObject({ error: 'whole_file_only' })
  expect((await post(worktree.id, 'conflicts/take', { path: 'logo.png', side: 'theirs' })).status).toBe(200)
  expect(await read(repo, 'logo.png')).toBe('side\0')
})

test('restart brings back the markers, labelled for each side, with the base', async () => {
  const { repo, worktree } = await setup()
  await diverge(repo)
  attempt(repo, 'merge', '-q', 'side')
  await writeFile(join(repo, 'README.md'), 'a bad edit\n')

  const res = await post(worktree.id, 'conflicts/restart', { path: 'README.md' })

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ operation: 'merge', conflicted: 1 })
  expect(await read(repo)).toBe(['<<<<<<< main', 'main', '||||||| base', '# test', '=======', 'side', '>>>>>>> side', ''].join('\n'))
})

test('restart and take refuse a file that isn’t conflicted, or a side the conflict has no copy of', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'gone.txt', 'base\n')
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'gone.txt', 'changed\n')
  git(repo, 'checkout', '-q', 'main')
  git(repo, 'rm', '-q', 'gone.txt')
  git(repo, 'commit', '-qm', 'Remove gone.txt')
  attempt(repo, 'merge', '-q', 'side')

  expect((await post(worktree.id, 'conflicts/take', { path: 'README.md', side: 'ours' })).body).toEqual({ error: 'not_conflicted', message: 'That file isn’t conflicted.' })
  expect((await post(worktree.id, 'conflicts/restart', { path: 'README.md' })).body).toMatchObject({ error: 'not_conflicted' })
  expect((await post(worktree.id, 'conflicts/restart', { path: 'gone.txt' })).body).toMatchObject({ error: 'no_stage' })
  expect((await post(worktree.id, 'conflicts/take', { path: 'gone.txt', side: 'mine' })).status).toBe(400)
})

test('marking a file resolved refuses while it still has markers, and force stages it anyway', async () => {
  const { repo, worktree } = await setup()
  await diverge(repo)
  attempt(repo, 'merge', '-q', 'side')

  const refused = await post(worktree.id, 'stage', { paths: ['README.md'] })
  expect(refused.status).toBe(409)
  expect(refused.body).toEqual({ error: 'conflict_markers', message: 'README.md still has 1 conflict.' })
  expect(porcelain(repo)).toBe('UU README.md')

  expect((await post(worktree.id, 'stage', { paths: ['README.md'], force: true })).status).toBe(204)
  expect(porcelain(repo)).toBe('M  README.md')
})

test('staging a directory refuses while a conflicted file under it still has markers', async () => {
  const { repo, worktree } = await setup()
  await mkdir(join(repo, 'docs'))
  await commit(repo, 'docs/guide.md', 'base\n')
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'docs/guide.md', 'side\n')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'docs/guide.md', 'main\n')
  attempt(repo, 'merge', '-q', 'side')

  const refused = await post(worktree.id, 'stage', { paths: ['docs'] })

  expect(refused.status).toBe(409)
  expect(refused.body.error).toBe('conflict_markers')
  expect(porcelain(repo)).toBe('UU docs/guide.md')
})

test('a resolved file with no markers left stages as usual', async () => {
  const { repo, worktree } = await setup()
  await diverge(repo)
  attempt(repo, 'merge', '-q', 'side')
  await writeFile(join(repo, 'README.md'), 'both\n')

  expect((await post(worktree.id, 'stage', { paths: ['README.md'] })).status).toBe(204)
  expect(porcelain(repo)).toBe('M  README.md')
})

test('take and restart ask first while something is working in the worktree, and go ahead when forced', async () => {
  const { repo, worktree } = await setup(undefined, { busy: [() => 'Claude is working in this worktree.'] })
  await diverge(repo)
  attempt(repo, 'merge', '-q', 'side')

  for (const [route, body] of [['conflicts/restart', { path: 'README.md' }], ['conflicts/take', { path: 'README.md', side: 'theirs' }]] as const) {
    expect((await post(worktree.id, route, body)).body).toEqual({ error: 'worktree_busy', message: 'Claude is working in this worktree.' })
    expect((await post(worktree.id, route, { ...body, force: true })).status).toBe(200)
  }
  expect(porcelain(repo)).toBe('M  README.md')
})

test('a conflicted file deleted from disk still counts as conflicted, with no markers', async () => {
  const { repo, worktree } = await setup()
  await diverge(repo)
  attempt(repo, 'merge', '-q', 'side')
  await rm(join(repo, 'README.md'))

  expect((await conflicts(worktree.id)).files).toEqual([{ path: 'README.md', kind: 'both-modified', binary: false, markers: 0, line: null }])
})
