import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree, WorktreeOrigin } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, followed } from './helpers.ts'
import { git, initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

type Choices = {
  defaultBranch: string
  branches: string[]
  freeWorktrees: Array<{ path: string; branch: string }>
  freeBranches: Array<{ branch: string; remote: string | null; updatedAt: number }>
}

async function setup(dataDir?: string) {
  svc = await bootService({ dataDir })
  const project = await addProject(svc, await initRepo())
  return { project, folder: (await list(project)).find((w) => w.isPrimary)! }
}

const list = async (project: Project) => (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
const choices = async (project: Project) => (await svc.get(`/v1/projects/${project.id}/worktree-choices`)).body as Choices

test('the project folder is Main, and stays: it can’t be archived, so it can’t be deleted', async () => {
  const { project, folder } = await setup()
  expect(folder).toMatchObject({ name: 'Main', branch: 'main', path: project.repoPath, isPrimary: true, archivedAt: null })
  const seen: string[] = []
  svc.service.ctx.onArchive((w) => void seen.push(w.id))

  const archived = await svc.post(`/v1/worktrees/${folder.id}/archive`)
  expect(archived.status).toBe(409)
  expect(archived.body).toMatchObject({ error: 'project_folder', message: 'Main is the project folder, so it stays.' })
  expect((await svc.del(`/v1/worktrees/${folder.id}`)).status).toBe(409)
  expect(seen).toEqual([])
  expect(await list(project)).toEqual([expect.objectContaining({ id: folder.id, archivedAt: null })])
})

test("Main keeps its name as the project folder's branch follows what is checked out there", async () => {
  const { project, folder } = await setup()
  git(project.repoPath, 'checkout', '-q', '-b', 'spike')
  expect(await followed(svc, folder, 'spike')).toMatchObject({ branch: 'spike', name: 'Main' })
})

test('on starting, a project folder keeps the name it has, an archived one comes back, and a project without one gets Main', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gouda-main-'))
  const { project, folder } = await setup(dataDir)
  const other = await addProject(svc, await initRepo())
  const otherFolder = (await list(other)).find((w) => w.isPrimary)!
  const third = await addProject(svc, await initRepo())
  const thirdFolder = (await list(third)).find((w) => w.isPrimary)!
  svc.service.db.run("UPDATE worktrees SET name = 'Hotfixes', name_custom = 1 WHERE id = ?", folder.id)
  svc.service.ctx.worktrees.update(otherFolder.id, { archivedAt: Date.now() })
  git(other.repoPath, 'checkout', '-q', '-b', 'spike')
  svc.service.ctx.worktrees.delete(thirdFolder.id)
  await svc.close()

  svc = await bootService({ dataDir })

  expect(await list(project)).toEqual([expect.objectContaining({ id: folder.id, name: 'Hotfixes', archivedAt: null })])
  expect(await list(other)).toEqual([expect.objectContaining({ id: otherFolder.id, name: 'Main', branch: 'spike', archivedAt: null })])
  expect(await list(third)).toEqual([expect.objectContaining({ name: 'Main', branch: 'main', isPrimary: true, path: third.repoPath, archivedAt: null })])
})

test("a linked worktree's branch follows a switch made in a terminal, keeping a name you gave it", async () => {
  const { project } = await setup()
  git(project.repoPath, 'branch', 'loose')
  const plain = await createWorktree(svc, project, { kind: 'branch', branch: 'loose' })
  const named = await createWorktree(svc, project, { name: 'Named' })
  const events = await svc.events()
  git(plain.path, 'switch', '-q', '-c', 'spike')
  git(named.path, 'switch', '-q', '-c', 'other')
  expect(await followed(svc, plain, 'spike')).toMatchObject({ branch: 'spike', name: 'spike' })
  expect(await followed(svc, named, 'other')).toMatchObject({ branch: 'other', name: 'Named' })
  expect((await events.next((m) => m.channel === 'worktrees:followed' && (m.payload as { worktreeId: string }).worktreeId === plain.id)).payload)
    .toEqual({ projectId: project.id, worktreeId: plain.id, branch: 'spike', from: 'loose' })
  events.close()
})

test('a detached HEAD keeps the branch a worktree was last on', async () => {
  const { project } = await setup()
  const worktree = await createWorktree(svc, project, { name: 'feature' })
  git(worktree.path, 'switch', '-q', '--detach')
  expect((await svc.get(`/v1/worktrees/${worktree.id}/status`)).body.branch).toBeNull()
  expect((await list(project)).find((w) => w.id === worktree.id)).toMatchObject({ branch: 'feature', name: 'feature' })
})

test('restoring a worktree restores the branch it was last on', async () => {
  const { project } = await setup()
  const worktree = await createWorktree(svc, project, { name: 'feature' })
  git(worktree.path, 'switch', '-q', '-c', 'spike')
  await followed(svc, worktree, 'spike')
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(200)
  const restored = await svc.post(`/v1/worktrees/${worktree.id}/restore`)
  expect(restored.status).toBe(200)
  expect(restored.body).toMatchObject({ branch: 'spike', archivedAt: null })
  expect(git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('spike')
})

test('a worktree a workflow or a schedule made keeps its branch', async () => {
  const { project } = await setup()
  const { worktreeOps } = svc.service.ctx
  const origins: WorktreeOrigin[] = [
    { kind: 'workflow', runId: 'run', stepId: 'step' },
    { kind: 'schedule', workflowId: 'project:nightly', triggerId: 'nightly', slot: 'slot', base: 'main', branch: 'made-1' },
  ]
  for (const [i, origin] of origins.entries()) {
    const made = await worktreeOps.create(project.id, { kind: 'new', name: `made-${i}` }, { origin })
    await worktreeOps.provisioned(made.id)
    git(made.path, 'switch', '-q', '-c', `moved-${i}`)
    expect((await svc.get(`/v1/worktrees/${made.id}/status`)).body.branch).toBe(`moved-${i}`)
    expect((await list(project)).find((w) => w.id === made.id)).toMatchObject({ branch: `made-${i}` })
  }
})

test('worktrees git already has can be adopted', async () => {
  const { project } = await setup()
  const managed = await createWorktree(svc, project, { name: 'managed' })
  const outside = join(project.repoPath, '..', 'outside')
  git(project.repoPath, 'worktree', 'add', '-q', '-b', 'outside-branch', outside)
  git(project.repoPath, 'worktree', 'add', '-q', '--detach', join(project.repoPath, '..', 'detached'))

  const free = (await choices(project)).freeWorktrees
  expect(free).toEqual([{ path: outside, branch: 'outside-branch' }])
  expect(free.some((w) => w.path === managed.path)).toBe(false)

  const res = await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'existing', path: outside })
  expect(res.status).toBe(201)
  expect(res.body).toMatchObject({ name: 'outside-branch', branch: 'outside-branch', path: outside, isPrimary: false, provisioning: null })
  expect((await choices(project)).freeWorktrees).toEqual([])
})

test('only free worktrees can be adopted', async () => {
  const { project } = await setup()
  const managed = await createWorktree(svc, project, { name: 'managed' })
  for (const path of [managed.path, project.repoPath, '/tmp/nowhere']) {
    const res = await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'existing', path })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('worktree_not_free')
  }
})

test('an adopted worktree is removed when archived, like any other', async () => {
  const { project } = await setup()
  const outside = join(project.repoPath, '..', 'outside')
  git(project.repoPath, 'worktree', 'add', '-q', '-b', 'outside-branch', outside)
  const adopted = (await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'existing', path: outside, name: 'Outside' })).body as Worktree
  expect(adopted.name).toBe('Outside')
  expect((await svc.post(`/v1/worktrees/${adopted.id}/archive`)).status).toBe(200)
  expect(existsSync(outside)).toBe(false)
})

async function withBranches() {
  const ctx = await setup()
  const repo = ctx.project.repoPath
  git(repo, 'branch', 'loose')
  git(repo, 'remote', 'add', 'origin', join(repo, '..', 'origin.git'))
  git(repo, 'update-ref', 'refs/remotes/origin/theirs', 'HEAD')
  git(repo, 'update-ref', 'refs/remotes/origin/loose', 'HEAD')
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  git(repo, 'worktree', 'add', '-q', '-b', 'elsewhere', join(repo, '..', 'elsewhere'))
  await createWorktree(svc, ctx.project, { name: 'managed' })
  return ctx
}

test('choices list branches no worktree has, local ones before their remote copies', async () => {
  const { project } = await withBranches()
  const free = (await choices(project)).freeBranches
  expect(free.map((b) => [b.branch, b.remote]).sort()).toEqual([['loose', null], ['theirs', 'origin']])
  expect(free[0]!.updatedAt).toEqual(expect.any(Number))
})

test('a free local branch gets a worktree', async () => {
  const { project } = await withBranches()
  const created = await createWorktree(svc, project, { kind: 'branch', branch: 'loose' })
  expect(created).toMatchObject({ name: 'loose', branch: 'loose', provisioning: null, isPrimary: false })
  expect(git(created.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('loose')
  expect((await choices(project)).freeBranches.map((b) => b.branch)).toEqual(['theirs'])
})

test('a remote-only branch gets a local branch that tracks it', async () => {
  const { project } = await withBranches()
  const created = await createWorktree(svc, project, { kind: 'branch', branch: 'theirs', name: 'Their work' })
  expect(created).toMatchObject({ name: 'Their work', branch: 'theirs', provisioning: null })
  expect(git(created.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/theirs')
})

test('a branch that already has a worktree is refused', async () => {
  const { project } = await withBranches()
  for (const branch of ['main', 'elsewhere', 'managed', 'nope']) {
    const res = await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'branch', branch })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('branch_not_free')
  }
})

test('new is the default kind, and choices list base branches', async () => {
  const { project } = await setup()
  git(project.repoPath, 'branch', 'develop')
  expect(await choices(project)).toMatchObject({ defaultBranch: 'main', branches: ['main', 'develop'] })
  const created = await createWorktree(svc, project, { name: 'plain' })
  expect(created).toMatchObject({ isPrimary: false, branch: 'plain' })
})

test('adopting a worktree is announced', async () => {
  const { project } = await setup()
  const outside = join(project.repoPath, '..', 'outside')
  git(project.repoPath, 'worktree', 'add', '-q', '-b', 'outside-branch', outside)
  const events = await svc.events()
  await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'existing', path: outside })
  await events.next((m) => m.channel === 'worktrees:changed')
  events.close()
})
