import { readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { Changes } from '../src/contract/changes.ts'
import { changesPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup() {
  svc = await bootService({ plugins: [changesPlugin()] })
  const repo = await initRepo()
  await writeFile(join(repo, 'a.txt'), 'one\ntwo\nthree\n')
  await writeFile(join(repo, 'b.txt'), 'bee\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, worktree }
}

const changes = async (id: string) => ((await svc.get(`/v1/worktrees/${id}/changes`)).body as Changes).files

test('a clean worktree has no changes', async () => {
  const { worktree } = await setup()
  expect(await changes(worktree.id)).toEqual([])
})

test('modified, untracked and deleted files are listed with line counts', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'one\n2\nthree\nfour\n')
  await writeFile(join(repo, 'new.txt'), 'x\ny\n')
  await rm(join(repo, 'b.txt'))
  expect(await changes(worktree.id)).toEqual([
    { path: 'a.txt', staged: null, unstaged: 'modified', additions: 2, deletions: 1 },
    { path: 'b.txt', staged: null, unstaged: 'deleted', additions: 0, deletions: 1 },
    { path: 'new.txt', staged: null, unstaged: 'untracked', additions: 2, deletions: 0 },
  ])
})

test('staging and unstaging move a file between sides', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'changed\n')
  await writeFile(join(repo, 'new.txt'), 'x\n')
  expect((await svc.post(`/v1/worktrees/${worktree.id}/changes/stage`, { paths: ['a.txt', 'new.txt'] })).status).toBe(204)
  expect(await changes(worktree.id)).toEqual([
    expect.objectContaining({ path: 'a.txt', staged: 'modified', unstaged: null }),
    expect.objectContaining({ path: 'new.txt', staged: 'added', unstaged: null }),
  ])
  await svc.post(`/v1/worktrees/${worktree.id}/changes/unstage`, { paths: ['new.txt'] })
  expect((await changes(worktree.id)).find((f) => f.path === 'new.txt')).toMatchObject({ staged: null, unstaged: 'untracked' })
})

test('diffs come back for unstaged, staged and untracked files', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'one\n2\nthree\n')
  await writeFile(join(repo, 'new.txt'), 'fresh\n')
  const unstaged = (await svc.get(`/v1/worktrees/${worktree.id}/changes/diff?path=a.txt`)).body
  expect(unstaged.diff).toContain('-two')
  expect(unstaged.diff).toContain('+2')
  const untracked = (await svc.get(`/v1/worktrees/${worktree.id}/changes/diff?path=new.txt`)).body
  expect(untracked.diff).toContain('+fresh')
  await svc.post(`/v1/worktrees/${worktree.id}/changes/stage`, { paths: ['a.txt'] })
  expect((await svc.get(`/v1/worktrees/${worktree.id}/changes/diff?path=a.txt`)).body.diff).toBe('')
  expect((await svc.get(`/v1/worktrees/${worktree.id}/changes/diff?path=a.txt&staged=1`)).body.diff).toContain('+2')
})

test('committing records the staged files and updates git status', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'committed\n')
  await writeFile(join(repo, 'b.txt'), 'left alone\n')
  await svc.post(`/v1/worktrees/${worktree.id}/changes/stage`, { paths: ['a.txt'] })
  const events = await svc.events()
  const res = await svc.post(`/v1/worktrees/${worktree.id}/changes/commit`, { message: 'Update a' })
  expect(res.status).toBe(200)
  expect(res.body.sha).toMatch(/^[0-9a-f]{40}$/)
  expect(git(repo, 'log', '-1', '--format=%s')).toBe('Update a')
  expect(git(repo, 'show', '--name-only', '--format=', 'HEAD')).toBe('a.txt')
  expect(await changes(worktree.id)).toEqual([expect.objectContaining({ path: 'b.txt', unstaged: 'modified' })])
  await events.next((m) => m.channel === 'git:status')
  events.close()
})

test('commit with "all" stages everything first', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'x\n')
  await writeFile(join(repo, 'new.txt'), 'y\n')
  expect((await svc.post(`/v1/worktrees/${worktree.id}/changes/commit`, { message: 'Everything', all: true })).status).toBe(200)
  expect(await changes(worktree.id)).toEqual([])
  expect(readFileSync(join(repo, 'new.txt'), 'utf8')).toBe('y\n')
})

test('a commit needs a message and something staged', async () => {
  const { repo, worktree } = await setup()
  expect((await svc.post(`/v1/worktrees/${worktree.id}/changes/commit`, { message: '  ' })).status).toBe(400)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/changes/commit`, { message: 'nothing' })).status).toBe(409)
  await writeFile(join(repo, 'a.txt'), 'x\n')
  expect((await svc.post(`/v1/worktrees/${worktree.id}/changes/commit`, { message: 'unstaged only' })).status).toBe(409)
})

test('paths outside the worktree are refused', async () => {
  const { worktree } = await setup()
  expect((await svc.get(`/v1/worktrees/${worktree.id}/changes/diff?path=../etc/passwd`)).status).toBe(400)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/changes/stage`, { paths: ['/etc/passwd'] })).status).toBe(400)
})

test('a diff names its path exactly, so brackets in a name never match another file', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a1.ts'), 'tracked\n')
  git(repo, 'add', 'a1.ts')
  git(repo, 'commit', '-qm', 'a1')
  await writeFile(join(repo, 'a1.ts'), 'changed\n')
  await writeFile(join(repo, 'a[1].ts'), 'new\n')

  const res = await svc.get(`/v1/worktrees/${worktree.id}/changes/diff?path=${encodeURIComponent('a[1].ts')}`)

  expect(res.body.diff).toContain('+new')
  expect(res.body.diff).not.toContain('changed')
  git(repo, 'add', 'a1.ts')
  const staged = await svc.get(`/v1/worktrees/${worktree.id}/changes/diff?path=${encodeURIComponent('a[1].ts')}&staged=1`)
  expect(staged.body.diff).toBe('')
})

test('a worktree still being made refuses every change to it', async () => {
  const { worktree } = await setup()
  await svc.patch(`/v1/projects/${worktree.projectId}`, { postCreateCommand: 'sleep 2' })
  const created = await svc.post(`/v1/projects/${worktree.projectId}/worktrees`, { name: 'fresh', base: 'main' })
  expect(created.body).toMatchObject({ provisioning: { status: 'running' } })
  const id = (created.body as Worktree).id

  const routes: Array<[string, unknown?]> = [
    ['stage', { paths: ['a.txt'] }],
    ['unstage', { paths: ['a.txt'] }],
    ['commit', { message: 'Too soon', all: true }],
    ['fetch'],
    ['pull'],
    ['rebase'],
    ['continue'],
    ['skip'],
    ['abort'],
    ['discard', { paths: ['a.txt'] }],
    ['discard-all'],
    ['message'],
  ]
  for (const [route, body] of routes) {
    const res = await svc.post(`/v1/worktrees/${id}/changes/${route}`, body)
    expect([route, res.status, res.body.error]).toEqual([route, 409, 'worktree_unavailable'])
  }
})
