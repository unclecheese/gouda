import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus, Worktree } from '@gouda/protocol/domain.ts'
import { bootWithAgents, newSession, prompt, waitForState } from '@gouda/plugin-agents/test/support.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { Branches, Stash } from '../src/contract/changes.ts'
import { changesPlugin } from '../src/server/plugin.ts'
import { bareRepo, commit, otherClone } from './remote.ts'

let svc: TestService
afterEach(async () => svc?.close())

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }

async function setup(origin?: string) {
  svc = await bootService({ plugins: [changesPlugin()], env })
  const repo = await initRepo({ origin })
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  if (origin) git(repo, 'push', '-q', '-u', 'origin', 'main')
  return { repo, project, worktree }
}

const route = (id: string, path: string) => `/v1/worktrees/${id}/changes/${path}`
const switchTo = (id: string, body: unknown) => svc.post(route(id, 'switch'), body)
const branches = async (id: string) => (await svc.get(route(id, 'branches'))).body as Branches
const record = async (worktree: Worktree) => ((await svc.get(`/v1/worktrees?projectId=${worktree.projectId}`)).body as Worktree[]).find((w) => w.id === worktree.id)!
const head = (path: string) => git(path, 'rev-parse', '--abbrev-ref', 'HEAD')

/** A branch `name` off main with one commit changing `file`, leaving main checked out. */
async function sideBranch(repo: string, name: string, file = `${name}.txt`, text?: string) {
  git(repo, 'checkout', '-q', '-b', name)
  await commit(repo, file, text)
  git(repo, 'checkout', '-q', 'main')
}

test('switching to a local branch checks it out, and the worktree follows it straight away', async () => {
  const { repo, project } = await setup()
  const linked = await createWorktree(svc, project, { kind: 'new', name: 'work', branch: 'work' })
  await sideBranch(repo, 'feat')

  const res = await switchTo(linked.id, { branch: 'feat' })

  expect(res.status).toBe(200)
  expect(res.body.status as GitStatus).toMatchObject({ branch: 'feat' })
  expect(head(linked.path)).toBe('feat')
  expect(await record(linked)).toMatchObject({ branch: 'feat' })
})

test('an origin-only branch becomes a local branch tracking origin’s copy', async () => {
  const origin = await bareRepo()
  const { repo, worktree } = await setup(origin)
  const other = await otherClone(origin)
  git(other, 'checkout', '-q', '-b', 'theirs')
  await commit(other, 'theirs.txt')
  git(other, 'push', '-q', 'origin', 'theirs')
  git(repo, 'fetch', '-q', 'origin')

  const res = await switchTo(worktree.id, { branch: 'theirs', remote: 'origin' })

  expect(res.status).toBe(200)
  expect(head(repo)).toBe('theirs')
  expect(git(repo, 'rev-parse', '--abbrev-ref', 'theirs@{upstream}')).toBe('origin/theirs')
  expect(git(repo, 'log', '-1', '--format=%s')).toBe('Add theirs.txt')
  expect(await record(worktree)).toMatchObject({ branch: 'theirs' })
})

/** `upstream`, a second bare remote, with a `shared` branch origin also has and an `up-only` branch only it has. Neither is local. */
async function withUpstream(repo: string) {
  const upstream = await bareRepo()
  git(repo, 'remote', 'add', 'upstream', upstream)
  await sideBranch(repo, 'shared')
  await sideBranch(repo, 'up-only')
  git(repo, 'push', '-q', 'upstream', 'main', 'shared', 'up-only')
  git(repo, 'push', '-q', 'origin', 'shared')
  git(repo, 'branch', '-q', '-D', 'shared', 'up-only')
  git(repo, 'fetch', '-q', 'upstream')
  return upstream
}

test('a branch from any remote becomes a local branch tracking that remote’s copy', async () => {
  const { repo, worktree } = await setup(await bareRepo())
  await withUpstream(repo)

  const res = await switchTo(worktree.id, { branch: 'up-only', remote: 'upstream' })

  expect(res.status).toBe(200)
  expect(head(repo)).toBe('up-only')
  expect(git(repo, 'rev-parse', '--abbrev-ref', 'up-only@{upstream}')).toBe('upstream/up-only')
  expect(await record(worktree)).toMatchObject({ branch: 'up-only' })
})

test('once one remote’s copy of a branch is checked out, another remote’s copy of it is refused as taken', async () => {
  const { repo, worktree } = await setup(await bareRepo())
  await withUpstream(repo)

  expect((await switchTo(worktree.id, { branch: 'shared', remote: 'upstream' })).status).toBe(200)
  const res = await switchTo(worktree.id, { branch: 'shared', remote: 'origin' })

  expect(res.body).toEqual({ error: 'branch_exists', message: 'Your shared branch already tracks upstream/shared.' })
  expect(git(repo, 'rev-parse', '--abbrev-ref', 'shared@{upstream}')).toBe('upstream/shared')
})

test('creating a branch starts it from here, or from the base given', async () => {
  const { repo, worktree } = await setup()
  await sideBranch(repo, 'side')

  expect((await switchTo(worktree.id, { branch: 'from-here', create: {} })).status).toBe(200)
  expect(head(repo)).toBe('from-here')
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'main'))

  expect((await switchTo(worktree.id, { branch: 'from-side', create: { base: 'side' } })).status).toBe(200)
  expect(head(repo)).toBe('from-side')
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'side'))
  expect(await record(worktree)).toMatchObject({ branch: 'from-side' })

  const exists = await switchTo(worktree.id, { branch: 'side', create: {} })
  expect(exists.status).toBe(409)
  expect(exists.body).toEqual({ error: 'branch_exists', message: 'You already have a side branch.' })
  expect(head(repo)).toBe('from-side')
})

test('names that aren’t safe, branches that don’t exist and remotes that aren’t there are refused as bad branches', async () => {
  const { repo, worktree } = await setup()
  for (const body of [
    { branch: 'x;rm -rf ~' },
    { branch: '-f' },
    { branch: 'bad..name', create: {} },
    { branch: 'ok', create: { base: '$(evil)' } },
    { branch: 'ok', create: { base: 'missing' } },
    { branch: 'missing' },
    { branch: 'main', remote: 'upstream' },
    { branch: 'main', remote: '../heads' },
    { branch: 'main', remote: '-x' },
    {},
  ]) {
    const res = await switchTo(worktree.id, body)
    expect(res.status, JSON.stringify(body)).toBe(400)
    expect(res.body).toMatchObject({ error: 'bad_branch' })
  }
  expect(head(repo)).toBe('main')
  expect(git(repo, 'branch', '--list', 'ok')).toBe('')
})

test('a branch checked out in another worktree is refused, naming that worktree', async () => {
  const { repo, project, worktree } = await setup()
  const feature = await createWorktree(svc, project, { kind: 'new', name: 'Feature work', branch: 'feature' })

  const res = await switchTo(worktree.id, { branch: 'feature' })

  expect(res.status).toBe(409)
  expect(res.body).toMatchObject({ error: 'branch_in_use', worktree: { path: feature.path, id: feature.id, name: 'Feature work' }, message: 'feature is checked out in another worktree, “Feature work”. Go there to work on it.' })
  expect(head(repo)).toBe('main')
  expect((await switchTo(feature.id, { branch: 'main' })).body).toMatchObject({ message: 'main is checked out in another worktree, “main”. Go there to work on it.' })
})

test('changes a switch would overwrite are refused, then stashed and left stashed by Stash and switch', async () => {
  const { repo, worktree } = await setup()
  await sideBranch(repo, 'side', 'README.md', '# side\n')
  await writeFile(join(repo, 'README.md'), '# mine\n')
  await writeFile(join(repo, 'new.txt'), 'new\n')

  const refused = await switchTo(worktree.id, { branch: 'side' })
  expect(refused.status).toBe(409)
  expect(refused.body).toMatchObject({ error: 'switch_dirty' })
  expect(head(repo)).toBe('main')
  expect(git(repo, 'status', '--porcelain')).toBe('M README.md\n?? new.txt')

  const events = await svc.events()
  const res = await switchTo(worktree.id, { branch: 'side', stash: true })

  expect(res.status).toBe(200)
  expect(head(repo)).toBe('side')
  expect(git(repo, 'status', '--porcelain')).toBe('')
  const stashes = (await svc.get(route(worktree.id, 'stashes'))).body as Stash[]
  expect(stashes).toEqual([expect.objectContaining({ sha: res.body.stashed, branch: 'main', message: 'before switching to side' })])
  await events.next((m) => m.channel === 'changes:stashes')
  events.close()

  expect((await switchTo(worktree.id, { branch: 'main' })).status).toBe(200)
  expect(git(repo, 'status', '--porcelain')).toBe('')
  expect((await svc.get(route(worktree.id, 'stashes'))).body).toHaveLength(1)
})

test('Stash and switch that git refuses puts the changes back and leaves no stash', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'worktree', 'add', '-q', '-b', 'elsewhere', `${repo}-elsewhere`)
  await writeFile(join(repo, 'README.md'), '# mine\n')
  await writeFile(join(repo, 'new.txt'), 'new\n')

  const res = await switchTo(worktree.id, { branch: 'elsewhere', stash: true })

  expect(res.status).toBe(409)
  expect(res.body).toMatchObject({ error: 'branch_in_use' })
  expect(res.body).not.toHaveProperty('stashed')
  expect(head(repo)).toBe('main')
  expect(git(repo, 'status', '--porcelain')).toBe('M README.md\n?? new.txt')
  expect((await svc.get(route(worktree.id, 'stashes'))).body).toEqual([])
})

test('changes a switch doesn’t touch come along, as git carries them', async () => {
  const { repo, worktree } = await setup()
  await sideBranch(repo, 'side')
  await writeFile(join(repo, 'README.md'), '# mine\n')

  const res = await switchTo(worktree.id, { branch: 'side' })

  expect(res.status).toBe(200)
  expect(res.body.stashed).toBeNull()
  expect(git(repo, 'status', '--porcelain')).toBe('M README.md')
})

test('a switch waits for a merge in progress, and a workflow’s worktree never switches', async () => {
  const { repo, project, worktree } = await setup()
  await sideBranch(repo, 'side', 'README.md', '# side\n')
  await commit(repo, 'README.md', '# main\n')
  expect(() => git(repo, 'merge', '-q', 'side')).toThrow()

  const merging = await switchTo(worktree.id, { branch: 'side' })
  expect(merging.status).toBe(409)
  expect(merging.body).toEqual({ error: 'operation_in_progress', message: 'A merge is in progress. Continue or abort it first.' })

  const { worktreeOps } = svc.service.ctx
  const made = await worktreeOps.create(project.id, { kind: 'new', name: 'made', branch: 'made' }, { origin: { kind: 'workflow', runId: 'run', stepId: 'step' } })
  await worktreeOps.provisioned(made.id)
  const owned = await switchTo(made.id, { branch: 'other', create: {} })
  expect(owned.status).toBe(409)
  expect(owned.body).toMatchObject({ error: 'worktree_owned' })
  expect(head(made.path)).toBe('made')
})

test('a switch while Claude is mid-turn in the worktree asks first, and goes ahead when forced', async () => {
  const booted = await bootWithAgents({ plugins: (agents) => [changesPlugin({ busy: [agents.busy] })] })
  svc = booted.svc
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await sideBranch(repo, 'side')
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')

  const refused = await switchTo(worktree.id, { branch: 'side' })
  expect(refused.status).toBe(409)
  expect(refused.body).toEqual({ error: 'worktree_busy', message: 'Claude is working in this worktree.' })
  expect(head(repo)).toBe('main')

  expect((await switchTo(worktree.id, { branch: 'side', force: true })).status).toBe(200)
  expect(head(repo)).toBe('side')
})

test('branches lists local ones newest first, then remote-only ones, naming the worktree each is checked out in', async () => {
  const origin = await bareRepo()
  const { repo, project, worktree } = await setup(origin)
  await sideBranch(repo, 'older')
  await new Promise((resolve) => setTimeout(resolve, 1100))
  await sideBranch(repo, 'newer')
  git(repo, 'push', '-q', 'origin', 'older')
  const other = await otherClone(origin)
  git(other, 'checkout', '-q', '-b', 'theirs')
  await commit(other, 'theirs.txt')
  git(other, 'push', '-q', 'origin', 'theirs')
  git(repo, 'fetch', '-q', 'origin')
  const feature = await createWorktree(svc, project, { kind: 'new', name: 'Feature work', branch: 'feature' })

  const listed = await branches(worktree.id)

  expect(listed.current).toBe('main')
  const local = listed.branches.filter((b) => b.remote == null).map((b) => b.name)
  expect(local.indexOf('newer')).toBeLessThan(local.indexOf('older'))
  expect(listed.branches.filter((b) => b.remote != null)).toEqual([expect.objectContaining({ name: 'theirs', remote: 'origin', updatedAt: expect.any(Number) })])
  expect(listed.branches.find((b) => b.name === 'feature')).toMatchObject({ remote: null, worktree: { path: feature.path, id: feature.id, name: 'Feature work' } })
  expect(listed.branches.find((b) => b.name === 'older')).not.toHaveProperty('worktree')
  expect(listed.branches.find((b) => b.name === 'main')).not.toHaveProperty('worktree')

  expect((await branches(feature.id)).branches.find((b) => b.name === 'main')).toMatchObject({ worktree: { id: worktree.id } })
})

test('branches lists each remote’s after the local ones, the base remote first, leaving out copies a local branch has the name of', async () => {
  const { repo, project, worktree } = await setup(await bareRepo())
  await withUpstream(repo)
  expect((await svc.patch(`/v1/projects/${project.id}`, { baseRemote: 'upstream' })).status).toBe(200)

  const listed = await branches(worktree.id)

  expect(listed.remotes).toEqual(['upstream', 'origin'])
  expect(listed.branches.map((b) => b.remote)).toEqual([null, 'upstream', 'upstream', 'origin'])
  expect(listed.branches.filter((b) => b.remote === 'upstream').map((b) => b.name).sort()).toEqual(['shared', 'up-only'])
  expect(listed.branches.filter((b) => b.remote === 'origin').map((b) => b.name)).toEqual(['shared'])

  git(repo, 'branch', '-q', '--track', 'shared', 'origin/shared')
  const after = await branches(worktree.id)
  expect(after.branches.filter((b) => b.remote != null).map((b) => `${b.remote}/${b.name}`)).toEqual(['upstream/up-only'])
})
