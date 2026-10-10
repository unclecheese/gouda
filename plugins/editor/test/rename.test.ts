import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { editorPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup() {
  svc = await bootService({ plugins: [editorPlugin()] })
  const repo = await initRepo()
  mkdirSync(join(repo, 'src', 'lib'), { recursive: true })
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(repo, 'src', 'b.ts'), 'export const b = 2\n')
  writeFileSync(join(repo, 'src', 'lib', 'deep.ts'), 'deep\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, project, worktree, rename: (path: unknown, name: unknown) => svc.post(`/v1/worktrees/${worktree.id}/editor/rename`, { path, name }) }
}

test('a file is renamed in its folder', async () => {
  const { repo, rename } = await setup()
  expect(await rename('src/a.ts', 'alpha.ts')).toEqual({ status: 200, body: { path: 'src/alpha.ts' } })
  expect(existsSync(join(repo, 'src', 'a.ts'))).toBe(false)
  expect(readFileSync(join(repo, 'src', 'alpha.ts'), 'utf8')).toBe('export const a = 1\n')
})

test('a folder is renamed with everything in it', async () => {
  const { repo, rename } = await setup()
  expect(await rename('src', 'source')).toEqual({ status: 200, body: { path: 'source' } })
  expect(readFileSync(join(repo, 'source', 'lib', 'deep.ts'), 'utf8')).toBe('deep\n')
  expect(existsSync(join(repo, 'src'))).toBe(false)
})

test('a symlink is renamed itself, even when it points out of the worktree', async () => {
  const { repo, rename } = await setup()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-outside-')))
  symlinkSync(outside, join(repo, 'escape'))
  symlinkSync('a.ts', join(repo, 'src', 'link.ts'))
  expect(await rename('escape', 'away')).toEqual({ status: 200, body: { path: 'away' } })
  expect(await rename('src/link.ts', 'alias.ts')).toEqual({ status: 200, body: { path: 'src/alias.ts' } })
  expect(readlinkSync(join(repo, 'away'))).toBe(outside)
  expect(lstatSync(join(repo, 'src', 'alias.ts')).isSymbolicLink()).toBe(true)
  expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1\n')
  expect(existsSync(join(outside, 'alias.ts'))).toBe(false)
})

test('a rename never lands on something already there', async () => {
  const { repo, rename } = await setup()
  expect(await rename('src/a.ts', 'b.ts')).toMatchObject({ status: 409, body: { error: 'exists' } })
  expect(await rename('src/a.ts', 'lib')).toMatchObject({ status: 409, body: { error: 'exists' } })
  expect(readFileSync(join(repo, 'src', 'b.ts'), 'utf8')).toBe('export const b = 2\n')
  expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1\n')
})

test('a rename that only changes case goes through', async () => {
  const { repo, rename } = await setup()
  expect(await rename('src/a.ts', 'A.ts')).toEqual({ status: 200, body: { path: 'src/A.ts' } })
  expect(readdirSync(join(repo, 'src')).sort()).toEqual(['A.ts', 'b.ts', 'lib'])
})

test('a new name with a slash is refused, so nothing moves between folders', async () => {
  const { repo, rename } = await setup()
  for (const name of ['lib/a.ts', '../a.ts', '/a.ts']) {
    expect(await rename('src/a.ts', name)).toMatchObject({ status: 400, body: { error: 'invalid_name' } })
  }
  expect(existsSync(join(repo, 'src', 'a.ts'))).toBe(true)
})

test('empty names, . and .., and NUL are invalid_name at either end', async () => {
  const { rename } = await setup()
  for (const name of ['', '.', '..', 'a\0b', undefined, 7]) {
    expect(await rename('src/a.ts', name)).toMatchObject({ status: 400, body: { error: 'invalid_name' } })
  }
  for (const path of ['.', '..', 'src/../a.ts', 'src//a.ts', 'src/', undefined]) {
    expect(await rename(path, 'x.ts')).toMatchObject({ status: 400, body: { error: 'invalid_name' } })
  }
})

test('the worktree itself and anything at or inside .git are protected at either end', async () => {
  const { repo, rename } = await setup()
  expect(await rename('', 'elsewhere')).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(await rename('.git', 'git')).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(await rename('.git/config', 'config2')).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(await rename('src', '.git')).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(await rename('src/a.ts', '.GIT')).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(existsSync(join(repo, '.git', 'config'))).toBe(true)
  expect(existsSync(join(repo, 'src'))).toBe(true)
})

test('a .git reached through a symlink is protected', async () => {
  const { repo, rename } = await setup()
  symlinkSync('.git', join(repo, 'g'))
  expect(await rename('g/config', 'config2')).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(await rename('g/hooks', 'hooks2')).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(existsSync(join(repo, '.git', 'config'))).toBe(true)
  expect(existsSync(join(repo, '.git', 'hooks'))).toBe(true)
})

test('an absolute path is path_outside and a missing one says so', async () => {
  const { rename } = await setup()
  expect(await rename('/etc/passwd', 'x')).toMatchObject({ status: 403, body: { error: 'path_outside', message: 'Paths are relative to the worktree.' } })
  expect(await rename(undefined, 'x')).toMatchObject({ status: 400, body: { error: 'invalid_name', message: 'No path given.' } })
})

test('a path through a symlink out of the worktree is refused', async () => {
  const { rename, repo } = await setup()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-outside-')))
  writeFileSync(join(outside, 'secret.txt'), 'secret\n')
  symlinkSync(outside, join(repo, 'escape'))
  expect(await rename('escape/secret.txt', 'leaked.txt')).toMatchObject({ status: 403, body: { error: 'path_outside' } })
  expect(existsSync(join(outside, 'secret.txt'))).toBe(true)
})

test('renaming something that is not there is not_found', async () => {
  const { rename } = await setup()
  expect(await rename('src/missing.ts', 'found.ts')).toMatchObject({ status: 404, body: { error: 'not_found' } })
  expect(await rename('nowhere/missing.ts', 'found.ts')).toMatchObject({ status: 404, body: { error: 'not_found' } })
})

test('an archived worktree is refused', async () => {
  const { project, rename } = await setup()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`, { force: true })).status).toBe(200)
  expect(await svc.post(`/v1/worktrees/${feature.id}/editor/rename`, { path: 'src/a.ts', name: 'z.ts' })).toMatchObject({ status: 409, body: { error: 'worktree_unavailable' } })
  expect((await rename('src/a.ts', 'z.ts')).status).toBe(200)
})

test('a rename republishes git status', async () => {
  const { worktree, rename } = await setup()
  await svc.get(`/v1/worktrees/${worktree.id}/status`)
  const events = await svc.events()
  await rename('src/a.ts', 'z.ts')
  expect((await events.next((m) => m.channel === 'git:status')).payload).toMatchObject({ worktreeId: worktree.id, status: { untracked: 1 } })
  events.close()
})
