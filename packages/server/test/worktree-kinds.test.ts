import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from './helpers.ts'
import { git, initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

type Choices = {
  defaultBranch: string
  branches: string[]
  freeWorktrees: Array<{ path: string; branch: string }>
  freeBranches: Array<{ branch: string; remote: string | null; updatedAt: number }>
  projectFolder: { available: boolean; branch: string | null }
}

async function setup() {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  return { project, folder: (await list(project)).find((w) => w.isPrimary)! }
}

const list = async (project: Project) => (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
const choices = async (project: Project) => (await svc.get(`/v1/projects/${project.id}/worktree-choices`)).body as Choices

test('only one project folder worktree can be active', async () => {
  const { project, folder } = await setup()
  expect((await choices(project)).projectFolder).toEqual({ available: false, branch: 'main' })
  const refused = await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'folder', name: 'second' })
  expect(refused.status).toBe(409)
  expect(refused.body.error).toBe('project_folder_in_use')

  expect((await svc.post(`/v1/worktrees/${folder.id}/archive`)).status).toBe(200)
  expect((await choices(project)).projectFolder.available).toBe(true)
  const created = await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'folder', name: 'hotfix' })
  expect(created.status).toBe(201)
  expect(created.body).toMatchObject({ name: 'hotfix', branch: 'main', path: project.repoPath, isPrimary: true, provisioning: null })

  expect((await svc.post(`/v1/worktrees/${folder.id}/restore`)).status).toBe(409)
})

test('archiving the project folder stops its work but leaves the folder alone, even with changes', async () => {
  const { project, folder } = await setup()
  await writeFile(join(project.repoPath, 'README.md'), 'edited\n')
  const seen: string[] = []
  svc.service.ctx.onArchive((w) => void seen.push(w.id))
  const res = await svc.post(`/v1/worktrees/${folder.id}/archive`)
  expect(res.status).toBe(200)
  expect(seen).toEqual([folder.id])
  expect(readFileSync(join(project.repoPath, 'README.md'), 'utf8')).toBe('edited\n')
})

test('an archived project folder restores without touching git, and can be deleted', async () => {
  const { project, folder } = await setup()
  await svc.post(`/v1/worktrees/${folder.id}/archive`)
  expect((await svc.post(`/v1/worktrees/${folder.id}/restore`)).body.archivedAt).toBeNull()
  await svc.post(`/v1/worktrees/${folder.id}/archive`)
  expect((await svc.del(`/v1/worktrees/${folder.id}`)).status).toBe(204)
  expect(await list(project)).toEqual([])
  expect(existsSync(project.repoPath)).toBe(true)
})

test("the project folder's branch follows what is checked out there", async () => {
  const { project, folder } = await setup()
  git(project.repoPath, 'checkout', '-q', '-b', 'spike')
  expect((await svc.get(`/v1/worktrees/${folder.id}/status`)).body.branch).toBe('spike')
  expect((await list(project)).find((w) => w.id === folder.id)).toMatchObject({ branch: 'spike', name: 'spike' })
})

test("a project folder you named keeps its name when the branch changes", async () => {
  const { project, folder } = await setup()
  await svc.post(`/v1/worktrees/${folder.id}/archive`)
  const named = (await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'folder', name: 'Hotfixes' })).body as Worktree
  git(project.repoPath, 'checkout', '-q', '-b', 'spike')
  expect((await svc.get(`/v1/worktrees/${named.id}/status`)).body.branch).toBe('spike')
  expect((await list(project)).find((w) => w.id === named.id)).toMatchObject({ branch: 'spike', name: 'Hotfixes' })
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

test('adopting a worktree or using the project folder is announced', async () => {
  const { project, folder } = await setup()
  const outside = join(project.repoPath, '..', 'outside')
  git(project.repoPath, 'worktree', 'add', '-q', '-b', 'outside-branch', outside)
  const events = await svc.events()
  await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'existing', path: outside })
  await events.next((m) => m.channel === 'worktrees:changed')
  await svc.post(`/v1/worktrees/${folder.id}/archive`)
  await events.next((m) => m.channel === 'worktrees:changed')
  await svc.post(`/v1/projects/${project.id}/worktrees`, { kind: 'folder', name: 'again' })
  await events.next((m) => m.channel === 'worktrees:changed')
  events.close()
})
