import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from './helpers.ts'
import { git, initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup() {
  svc = await bootService()
  const project = await addProject(svc, await initRepo())
  const worktree = await createWorktree(svc, project, { name: 'feature' })
  return { project, worktree }
}

test('archiving removes the git worktree and keeps the row', async () => {
  const { project, worktree } = await setup()
  const res = await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  expect(res.status).toBe(200)
  expect(res.body.archivedAt).toEqual(expect.any(Number))
  expect(existsSync(worktree.path)).toBe(false)
  expect(git(project.repoPath, 'worktree', 'list')).not.toContain(worktree.path)
  const list = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(list.find((w) => w.id === worktree.id)?.archivedAt).toEqual(expect.any(Number))
})

test('a dirty worktree is not archived without confirmation', async () => {
  const { worktree } = await setup()
  await writeFile(join(worktree.path, 'wip.txt'), 'unsaved')
  const res = await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('worktree_dirty')
  expect(existsSync(join(worktree.path, 'wip.txt'))).toBe(true)

  const forced = await svc.post(`/v1/worktrees/${worktree.id}/archive`, { force: true })
  expect(forced.status).toBe(200)
  expect(existsSync(worktree.path)).toBe(false)
})

test('a worktree whose folder is already gone still archives', async () => {
  const { project, worktree } = await setup()
  git(project.repoPath, 'worktree', 'remove', '--force', worktree.path)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(200)
})

test.each([
  ['still registered', false],
  ['pruned from git', true],
])('a folder that lost its .git, %s, is archived and left on disk, saying why', async (_, pruned) => {
  const { project, worktree } = await setup()
  await rm(join(worktree.path, '.git'))
  if (pruned) git(project.repoPath, 'worktree', 'prune')
  const res = await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ id: worktree.id, archivedAt: expect.any(Number), folderKept: 'git no longer treats it as a worktree' })
  expect(existsSync(join(worktree.path, 'README.md'))).toBe(true)
  expect(git(project.repoPath, 'worktree', 'list')).not.toContain(worktree.path)
})

test('a worktree git refuses to remove is still archived, with git\'s reason', async () => {
  const { project, worktree } = await setup()
  git(project.repoPath, 'worktree', 'lock', '--reason', 'in use', worktree.path)
  const res = await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  expect(res.status).toBe(200)
  expect(res.body.archivedAt).toEqual(expect.any(Number))
  expect(res.body.folderKept).toMatch(/locked/)
  expect(existsSync(worktree.path)).toBe(true)
})

test('a worktree git removes says nothing about its folder', async () => {
  const { worktree } = await setup()
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).body).not.toHaveProperty('folderKept')
})

test('a custom remove command is used', async () => {
  const { project, worktree } = await setup()
  await svc.patch('/v1/settings', { removeWorktreeCommand: 'git worktree remove --force {path} && touch {repo_path}/removed-{branch}' })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(200)
  expect(existsSync(join(project.repoPath, 'removed-feature'))).toBe(true)
})

test('archive hooks run before the worktree is removed', async () => {
  const { worktree } = await setup()
  const seen: Array<{ id: string; existed: boolean }> = []
  svc.service.ctx.onArchive((w) => {
    seen.push({ id: w.id, existed: existsSync(w.path) })
  })
  await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  expect(seen).toEqual([{ id: worktree.id, existed: true }])
})

test('archive hooks see the archive request', async () => {
  const { worktree } = await setup()
  const seen: unknown[] = []
  svc.service.ctx.onArchive((_, request) => {
    seen.push(request)
  })
  await svc.post(`/v1/worktrees/${worktree.id}/archive`, { stopContainers: true })
  expect(seen).toEqual([{ stopContainers: true }])
})

test('a failing archive hook stops the archive', async () => {
  const { worktree } = await setup()
  svc.service.ctx.onArchive(() => {
    throw new Error('nope')
  })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(500)
  expect(existsSync(worktree.path)).toBe(true)
  const list = (await svc.get(`/v1/worktrees?projectId=${worktree.projectId}`)).body as Worktree[]
  expect(list.find((w) => w.id === worktree.id)?.archivedAt).toBeNull()
})

test('restoring recreates the worktree from its branch', async () => {
  const { worktree } = await setup()
  await writeFile(join(worktree.path, 'kept.txt'), 'committed')
  git(worktree.path, 'add', '.')
  git(worktree.path, '-c', 'user.email=a@b', '-c', 'user.name=A', 'commit', '-qm', 'work')
  await svc.post(`/v1/worktrees/${worktree.id}/archive`)

  const res = await svc.post(`/v1/worktrees/${worktree.id}/restore`)
  expect(res.status).toBe(200)
  expect(res.body.archivedAt).toBeNull()
  expect(existsSync(join(worktree.path, 'kept.txt'))).toBe(true)
})

test('restore fails cleanly when the branch is gone', async () => {
  const { project, worktree } = await setup()
  await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  git(project.repoPath, 'branch', '-D', 'feature')
  const res = await svc.post(`/v1/worktrees/${worktree.id}/restore`)
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('branch_missing')
})

test('an archived worktree can be deleted, and a live one cannot', async () => {
  const { project, worktree } = await setup()
  expect((await svc.del(`/v1/worktrees/${worktree.id}`)).status).toBe(409)
  await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  const deleted: string[] = []
  svc.service.ctx.onDelete((w) => { deleted.push(w.id) })
  expect((await svc.del(`/v1/worktrees/${worktree.id}`)).status).toBe(204)
  expect(deleted).toEqual([worktree.id])
  const list = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(list.map((w) => w.id)).not.toContain(worktree.id)
})
