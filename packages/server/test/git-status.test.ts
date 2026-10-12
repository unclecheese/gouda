import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus, Project, Worktree } from '@gouda/protocol/domain.ts'
import { git, initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function primary(s: TestService, repo: string): Promise<Worktree> {
  const project = (await s.post('/v1/projects', { path: repo })).body as Project
  return ((await s.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
}

test('a fresh worktree reports a clean status', async () => {
  svc = await bootService()
  const worktree = await primary(svc, await initRepo())
  const status = (await svc.get(`/v1/worktrees/${worktree.id}/status`)).body as GitStatus
  expect(status).toEqual({ branch: 'main', head: expect.stringMatching(/^[0-9a-f]{40}$/), dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: null, remote: 'origin', operation: null, conflicted: 0 })
})

test('moving HEAD publishes a status even when the counts read the same', async () => {
  svc = await bootService()
  const repo = await initRepo()
  const worktree = await primary(svc, repo)
  const before = ((await svc.get(`/v1/worktrees/${worktree.id}/status`)).body as GitStatus).head
  const events = await svc.events()
  git(repo, 'commit', '-q', '--amend', '-m', 'reworded')
  await svc.service.ctx.gitStatus.refresh(worktree)
  const message = await events.next((m) => m.channel === 'git:status')
  expect((message.payload as { status: GitStatus }).status.head).toBe(git(repo, 'rev-parse', 'HEAD'))
  expect((message.payload as { status: GitStatus }).status.head).not.toBe(before)
  events.close()
})

test('file changes are pushed as status events', async () => {
  svc = await bootService()
  const repo = await initRepo()
  const worktree = await primary(svc, repo)
  const events = await svc.events()
  await svc.get(`/v1/worktrees/${worktree.id}/status`)

  await writeFile(join(repo, 'new.txt'), 'hello')
  await writeFile(join(repo, 'README.md'), 'changed')
  const message = await events.next((m) => m.channel === 'git:status' && (m.payload as { status: GitStatus }).status.modified === 1 && (m.payload as { status: GitStatus }).status.untracked === 1)
  expect(message.payload).toMatchObject({ worktreeId: worktree.id, status: { dirty: true } })
  events.close()
})

test('ahead and behind count against the upstream', async () => {
  svc = await bootService()
  const upstream = await initRepo()
  const clone = `${upstream}-clone`
  git(upstream, 'clone', '-q', upstream, clone)
  git(clone, 'config', 'user.email', 't@e.com')
  git(clone, 'config', 'user.name', 'T')
  git(clone, 'commit', '--allow-empty', '-q', '-m', 'local')
  const worktree = await primary(svc, clone)
  const status = (await svc.get(`/v1/worktrees/${worktree.id}/status`)).body as GitStatus
  expect(status).toMatchObject({ ahead: 1, behind: 0, upstream: 'origin/main' })
})

test('statuses for all worktrees can be read at once', async () => {
  svc = await bootService()
  const worktree = await primary(svc, await initRepo())
  const all = (await svc.get('/v1/git/status')).body as Record<string, GitStatus>
  expect(all[worktree.id]).toMatchObject({ branch: 'main' })
})

test('a forced refresh publishes even when the status reads the same', async () => {
  svc = await bootService()
  const worktree = await primary(svc, await initRepo())
  await svc.get(`/v1/worktrees/${worktree.id}/status`)
  const events = await svc.events()
  await svc.service.ctx.gitStatus.refresh(worktree, { force: true })
  expect((await events.next((m) => m.channel === 'git:status')).payload).toMatchObject({ worktreeId: worktree.id, status: { dirty: false } })
  events.close()
})
