import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ExecResult } from '@gouda/server/exec.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { editorPlugin } from '../src/server/plugin.ts'
import { macTrash } from '../src/server/trash.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup(fails = false) {
  const trashed: string[] = []
  const trash = async (path: string) => {
    if (fails) throw new Error('The Trash is full.')
    trashed.push(path)
  }
  svc = await bootService({ plugins: [editorPlugin({ trash })] })
  const repo = realpathSync(await initRepo())
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const entry = (path: string, id = worktree.id) => `/v1/worktrees/${id}/editor/entry?path=${encodeURIComponent(path)}`
  return { repo, project, worktree, entry, trashed }
}

test('a file or folder goes to the Trash by its absolute path', async () => {
  const { repo, entry, trashed } = await setup()
  expect((await svc.del(entry('src/a.ts'))).status).toBe(204)
  expect((await svc.del(entry('src'))).status).toBe(204)
  expect(trashed).toEqual([join(repo, 'src', 'a.ts'), join(repo, 'src')])
})

test('a Trash that fails refuses the delete and leaves the file', async () => {
  const { repo, entry } = await setup(true)
  expect(await svc.del(entry('src/a.ts'))).toMatchObject({ status: 500, body: { error: 'trash_failed', message: expect.stringContaining('The Trash is full.') } })
  expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1\n')
})

test('a missing file is not_found and never reaches the Trash', async () => {
  const { entry, trashed } = await setup()
  expect(await svc.del(entry('src/b.ts'))).toMatchObject({ status: 404, body: { error: 'not_found' } })
  expect(trashed).toEqual([])
})

test('a symlink goes to the Trash itself, even one pointing out of the worktree', async () => {
  const { repo, entry, trashed } = await setup()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-outside-')))
  symlinkSync(outside, join(repo, 'away'))
  symlinkSync('src/a.ts', join(repo, 'near'))
  expect((await svc.del(entry('away'))).status).toBe(204)
  expect((await svc.del(entry('near'))).status).toBe(204)
  expect(trashed).toEqual([join(repo, 'away'), join(repo, 'near')])
})

test('the worktree, .git, bad names, traversal and a way out through a symlink are refused', async () => {
  const { repo, entry, trashed } = await setup()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-outside-')))
  writeFileSync(join(outside, 'secret'), 'x')
  symlinkSync(outside, join(repo, 'escape'))
  for (const path of ['', '.git', '.git/config', 'src/.git']) {
    expect(await svc.del(entry(path))).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  }
  for (const path of ['.', '..', 'src/../src', 'src//a.ts', 'src/']) {
    expect(await svc.del(entry(path))).toMatchObject({ status: 400, body: { error: 'invalid_name' } })
  }
  expect(await svc.del(entry('escape/secret'))).toMatchObject({ status: 403, body: { error: 'path_outside' } })
  expect(trashed).toEqual([])
  expect(existsSync(join(repo, '.git'))).toBe(true)
})

test('a .git reached through a symlink is protected, while the symlink itself can go', async () => {
  const { repo, entry, trashed } = await setup()
  symlinkSync('.git', join(repo, 'g'))
  expect(await svc.del(entry('g/config'))).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(await svc.del(entry('.GIT/config'))).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  expect(trashed).toEqual([])
  expect((await svc.del(entry('g'))).status).toBe(204)
  expect(trashed).toEqual([join(repo, 'g')])
})

test('an absolute path is path_outside and a missing one says so', async () => {
  const { worktree, entry, trashed } = await setup()
  expect(await svc.del(entry('/etc/passwd'))).toMatchObject({ status: 403, body: { error: 'path_outside', message: 'Paths are relative to the worktree.' } })
  expect(await svc.del(`/v1/worktrees/${worktree.id}/editor/entry`)).toMatchObject({ status: 400, body: { error: 'invalid_name', message: 'No path given.' } })
  expect(trashed).toEqual([])
})

test('an archived worktree is refused', async () => {
  const { project, entry, trashed } = await setup()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`, { force: true })).status).toBe(200)
  expect(await svc.del(entry('src/a.ts', feature.id))).toMatchObject({ status: 409, body: { error: 'worktree_unavailable' } })
  expect(trashed).toEqual([])
})

test('a delete republishes git status, even when the counts stay the same', async () => {
  const { repo, worktree, entry } = await setup()
  mkdirSync(join(repo, 'empty'))
  await svc.get(`/v1/worktrees/${worktree.id}/status`)
  const events = await svc.events()
  await svc.del(entry('empty'))
  expect((await events.next((m) => m.channel === 'git:status')).payload).toMatchObject({ worktreeId: worktree.id })
  events.close()
})

const ok: ExecResult = { code: 0, stdout: '', stderr: '', timedOut: false }

function macSetup(hasTrashCommand: boolean) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-trash-')))
  writeFileSync(join(dir, 'a.ts'), '')
  symlinkSync(join(dir, 'a.ts'), join(dir, 'link'))
  const runs: Array<{ file: string; args: string[] }> = []
  const trash = macTrash(async (file, args) => {
    runs.push({ file, args })
    return ok
  }, () => hasTrashCommand)
  return { dir, runs, trash }
}

test('the trash command moves a file or a symlink when macOS has it', async () => {
  const { dir, runs, trash } = macSetup(true)
  await trash(join(dir, 'a.ts'))
  await trash(join(dir, 'link'))
  expect(runs).toEqual([
    { file: '/usr/bin/trash', args: ['-s', join(dir, 'a.ts')] },
    { file: '/usr/bin/trash', args: ['-s', join(dir, 'link')] },
  ])
})

test('without the trash command Finder moves a file, but a symlink is refused since Finder may follow it', async () => {
  const { dir, runs, trash } = macSetup(false)
  await trash(join(dir, 'a.ts'))
  expect(runs).toHaveLength(1)
  expect(runs[0]).toMatchObject({ file: 'osascript', args: expect.arrayContaining([join(dir, 'a.ts')]) })
  await expect(trash(join(dir, 'link'))).rejects.toThrow(/symlink/)
  expect(runs).toHaveLength(1)
})

test('a failure says why, from Cocoa when it gives a reason', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-trash-')))
  const trash = macTrash(async () => ({ ...ok, code: 1, stderr: 'Error Domain=NSCocoaErrorDomain Code=513 "You don’t have permission."' }), () => true)
  await expect(trash(join(dir, 'x'))).rejects.toThrow('You don’t have permission.')
})
