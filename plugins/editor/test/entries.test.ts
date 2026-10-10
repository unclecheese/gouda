import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import type { WorktreeStore } from '@gouda/server/worktrees.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { editorPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

let worktrees: WorktreeStore

async function setup() {
  svc = await bootService({ plugins: [editorPlugin(), { id: 'store', init: (ctx) => void (worktrees = ctx.worktrees) }] })
  const repo = await initRepo()
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, project, worktree, base: `/v1/worktrees/${worktree.id}/editor` }
}

test('a new file is empty and makes the folders it needs', async () => {
  const { repo, base } = await setup()
  expect(await svc.post(`${base}/file`, { path: 'lib/util/strings.ts' })).toEqual({ status: 201, body: { path: 'lib/util/strings.ts' } })
  expect(readFileSync(join(repo, 'lib', 'util', 'strings.ts'), 'utf8')).toBe('')
  expect((await svc.post(`${base}/file`, { path: 'src/b.ts' })).status).toBe(201)
  expect(readFileSync(join(repo, 'src', 'b.ts'), 'utf8')).toBe('')
})

test('a file is never created over something already there', async () => {
  const { repo, base } = await setup()
  for (const path of ['src/a.ts', 'src', 'src/a.ts/inner.ts']) {
    expect(await svc.post(`${base}/file`, { path })).toMatchObject({ status: 409, body: { error: 'exists' } })
  }
  expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1\n')
})

test('a new folder makes its parents and is refused when it exists', async () => {
  const { repo, base } = await setup()
  expect(await svc.post(`${base}/folder`, { path: 'docs/guides' })).toEqual({ status: 201, body: { path: 'docs/guides' } })
  expect(statSync(join(repo, 'docs', 'guides')).isDirectory()).toBe(true)
  for (const path of ['docs/guides', 'docs', 'src/a.ts', 'src/a.ts/inner']) {
    expect(await svc.post(`${base}/folder`, { path })).toMatchObject({ status: 409, body: { error: 'exists' } })
  }
})

test('the worktree itself and anything at or inside .git are protected', async () => {
  const { repo, base } = await setup()
  for (const route of ['file', 'folder']) {
    for (const path of ['', '.git', '.git/hooks/pre-commit', 'src/.git', '.GIT/config']) {
      expect(await svc.post(`${base}/${route}`, { path })).toMatchObject({ status: 403, body: { error: 'protected_path' } })
    }
  }
  expect(existsSync(join(repo, 'src', '.git'))).toBe(false)
  expect(existsSync(join(repo, '.git', 'hooks', 'pre-commit'))).toBe(false)
})

test('a .git reached through a symlink is protected', async () => {
  const { repo, base } = await setup()
  symlinkSync('.git', join(repo, 'g'))
  for (const route of ['file', 'folder']) {
    expect(await svc.post(`${base}/${route}`, { path: 'g/hooks/pre-commit' })).toMatchObject({ status: 403, body: { error: 'protected_path' } })
    expect(await svc.post(`${base}/${route}`, { path: 'g/new' })).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  }
  expect(existsSync(join(repo, '.git', 'hooks', 'pre-commit'))).toBe(false)
  expect(existsSync(join(repo, '.git', 'new'))).toBe(false)
})

test('a file in the way of a folder is named', async () => {
  const { base } = await setup()
  for (const route of ['file', 'folder']) {
    expect(await svc.post(`${base}/${route}`, { path: 'src/a.ts/deep/codes.ts' })).toMatchObject({
      status: 409,
      body: { error: 'exists', message: "There's a file where a folder is needed: src/a.ts" },
    })
  }
})

test('an absolute path is path_outside and a missing one says so', async () => {
  const { base } = await setup()
  for (const route of ['file', 'folder']) {
    expect(await svc.post(`${base}/${route}`, { path: '/etc/passwd' })).toMatchObject({ status: 403, body: { error: 'path_outside', message: 'Paths are relative to the worktree.' } })
    expect(await svc.post(`${base}/${route}`, {})).toMatchObject({ status: 400, body: { error: 'invalid_name', message: 'No path given.' } })
  }
})

test('empty names, . and .., and NUL are invalid_name', async () => {
  const { repo, base } = await setup()
  for (const route of ['file', 'folder']) {
    for (const path of ['.', '..', 'src/./b.ts', 'src/../b.ts', 'src//b.ts', 'docs/', 'a\0b', undefined]) {
      expect(await svc.post(`${base}/${route}`, { path })).toMatchObject({ status: 400, body: { error: 'invalid_name' } })
    }
  }
  expect(existsSync(join(repo, 'b.ts'))).toBe(false)
})

test('a symlink out of the worktree is refused on the way to a new file or folder', async () => {
  const { repo, base } = await setup()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-outside-')))
  symlinkSync(outside, join(repo, 'escape'))
  for (const route of ['file', 'folder']) {
    expect(await svc.post(`${base}/${route}`, { path: 'escape/deep/new' })).toMatchObject({ status: 403, body: { error: 'path_outside' } })
  }
  expect(existsSync(join(outside, 'deep'))).toBe(false)
})

test('an archived worktree is refused', async () => {
  const { repo, project, base } = await setup()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`, { force: true })).status).toBe(200)
  for (const route of ['file', 'folder']) {
    expect(await svc.post(`/v1/worktrees/${feature.id}/editor/${route}`, { path: 'new' })).toMatchObject({ status: 409, body: { error: 'worktree_unavailable' } })
  }
  expect((await svc.post(`${base}/file`, { path: 'new.ts' })).status).toBe(201)
  expect(existsSync(join(repo, 'new.ts'))).toBe(true)
})

test('a worktree still being created refuses every change to its files', async () => {
  const { repo, worktree, base } = await setup()
  worktrees.update(worktree.id, { provisioning: { status: 'running', log: '' } })
  for (const res of [
    await svc.post(`${base}/file`, { path: 'new.ts' }),
    await svc.post(`${base}/folder`, { path: 'docs' }),
    await svc.post(`${base}/rename`, { path: 'src/a.ts', name: 'z.ts' }),
    await svc.del(`${base}/entry?path=src%2Fa.ts`),
  ]) expect(res).toMatchObject({ status: 409, body: { error: 'worktree_unavailable' } })
  expect(existsSync(join(repo, 'new.ts'))).toBe(false)
  expect(existsSync(join(repo, 'src', 'a.ts'))).toBe(true)
})

test('a new file or folder republishes git status, even when the counts stay the same', async () => {
  const { worktree, base } = await setup()
  await svc.get(`/v1/worktrees/${worktree.id}/status`)
  const events = await svc.events()
  await svc.post(`${base}/folder`, { path: 'empty' })
  expect((await events.next((m) => m.channel === 'git:status')).payload).toMatchObject({ worktreeId: worktree.id, status: { untracked: 0 } })
  await svc.post(`${base}/file`, { path: 'new.ts' })
  expect((await events.next((m) => m.channel === 'git:status')).payload).toMatchObject({ worktreeId: worktree.id, status: { untracked: 1 } })
  events.close()
})
