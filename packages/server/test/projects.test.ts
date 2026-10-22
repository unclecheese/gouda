import { existsSync } from 'node:fs'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

test('adding a repo creates a project and its primary worktree', async () => {
  svc = await bootService()
  const repo = await initRepo({ origin: 'git@github.com:acme/widgets.git', name: 'widgets' })
  const events = await svc.events()

  const res = await svc.post('/v1/projects', { path: repo })
  expect(res.status).toBe(201)
  const project = res.body as Project
  expect(project).toMatchObject({ name: 'widgets', slug: 'widgets', repoPath: repo, githubRepo: 'acme/widgets', defaultBranch: 'main' })
  expect(project.colour).toMatch(/^#/)
  await events.next((m) => m.channel === 'projects:changed')

  expect((await svc.get('/v1/projects')).body).toEqual([project])
  const worktrees = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(worktrees).toEqual([expect.objectContaining({ isPrimary: true, path: repo, branch: 'main', name: 'Main', archivedAt: null })])
  events.close()
})

test('a subfolder resolves to the repo root', async () => {
  svc = await bootService()
  const repo = await initRepo()
  await mkdir(join(repo, 'src'))
  const res = await svc.post('/v1/projects', { path: join(repo, 'src') })
  expect(res.body.repoPath).toBe(repo)
})

test('a name can be given, and a repo without a GitHub remote has no githubRepo', async () => {
  svc = await bootService()
  const repo = await initRepo()
  const res = await svc.post('/v1/projects', { path: repo, name: 'My Thing' })
  expect(res.body).toMatchObject({ name: 'My Thing', slug: 'my-thing', githubRepo: null })
})

test('a folder that is not a git repo is rejected', async () => {
  svc = await bootService()
  const dir = await mkdtemp(join(tmpdir(), 'not-a-repo-'))
  const res = await svc.post('/v1/projects', { path: dir })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('not_a_repo')
})

test('a missing folder is rejected', async () => {
  svc = await bootService()
  const res = await svc.post('/v1/projects', { path: '/definitely/not/here' })
  expect(res.status).toBe(400)
  expect(res.body.error).toBe('not_a_repo')
})

test('the same repo cannot be added twice', async () => {
  svc = await bootService()
  const repo = await initRepo()
  await svc.post('/v1/projects', { path: repo })
  const res = await svc.post('/v1/projects', { path: repo })
  expect(res.status).toBe(409)
})

test('each project gets its own colour', async () => {
  svc = await bootService()
  const a = (await svc.post('/v1/projects', { path: await initRepo() })).body as Project
  const b = (await svc.post('/v1/projects', { path: await initRepo() })).body as Project
  expect(a.colour).not.toBe(b.colour)
})

test('removing a project forgets it and its worktrees but leaves the repo on disk', async () => {
  svc = await bootService()
  const repo = await initRepo()
  const project = (await svc.post('/v1/projects', { path: repo })).body as Project
  expect((await svc.del(`/v1/projects/${project.id}`)).status).toBe(204)
  expect((await svc.get('/v1/projects')).body).toEqual([])
  expect((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body).toEqual([])
  expect(existsSync(join(repo, 'README.md'))).toBe(true)
})

test('projects can be reordered', async () => {
  svc = await bootService()
  const ids: string[] = []
  for (let i = 0; i < 3; i++) ids.push(((await svc.post('/v1/projects', { path: await initRepo() })).body as Project).id)
  const reordered = [ids[2]!, ids[0]!, ids[1]!]
  expect((await svc.post('/v1/projects/order', { ids: reordered })).status).toBe(204)
  expect(((await svc.get('/v1/projects')).body as Project[]).map((p) => p.id)).toEqual(reordered)
})

test('a project’s test patterns are saved without blank lines, cleared back to the defaults, and refused when unreadable', async () => {
  svc = await bootService()
  const project = (await svc.post('/v1/projects', { path: await initRepo() })).body as Project
  expect(project.testPatterns).toBeNull()

  const saved = await svc.patch(`/v1/projects/${project.id}`, { testPatterns: [' *.check.ts ', '', 'qa/'] })
  expect(saved.body).toMatchObject({ testPatterns: ['*.check.ts', 'qa/'] })
  for (const bad of ['*.ts', ['/(oops/'], ['x'.repeat(201)]]) {
    expect((await svc.patch(`/v1/projects/${project.id}`, { testPatterns: bad })).status, JSON.stringify(bad)).toBe(400)
  }
  expect(((await svc.get('/v1/projects')).body as Project[])[0]!.testPatterns).toEqual(['*.check.ts', 'qa/'])

  expect((await svc.patch(`/v1/projects/${project.id}`, { testPatterns: [' '] })).body).toMatchObject({ testPatterns: null })
})

test('a project can be renamed and given a post-create command', async () => {
  svc = await bootService()
  const project = (await svc.post('/v1/projects', { path: await initRepo() })).body as Project
  const res = await svc.patch(`/v1/projects/${project.id}`, { name: 'Renamed', postCreateCommand: 'pnpm install' })
  expect(res.body).toMatchObject({ name: 'Renamed', postCreateCommand: 'pnpm install' })
  expect(basename(res.body.repoPath)).toBe(basename(project.repoPath))
})
