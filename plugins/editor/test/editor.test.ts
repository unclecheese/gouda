import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { EditorFile, EditorListing, EditorSaved } from '../src/contract/editor.ts'
import { editorPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup() {
  svc = await bootService({ plugins: [editorPlugin()] })
  const repo = await initRepo()
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(repo, 'b.txt'), 'bee\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-outside-')))
  writeFileSync(join(outside, 'secret.txt'), 'TOP SECRET')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, outside, worktree, base: `/v1/worktrees/${worktree.id}/editor` }
}

const q = (path: string) => `?path=${encodeURIComponent(path)}`
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

test('a directory lists folders first, then files, without .git or node_modules', async () => {
  const { repo, base } = await setup()
  mkdirSync(join(repo, 'node_modules'))
  mkdirSync(join(repo, 'docs'))
  writeFileSync(join(repo, 'a.md'), '')
  const root = (await svc.get(`${base}/list${q('')}`)).body as EditorListing
  expect(root.entries).toEqual([
    { name: 'docs', dir: true },
    { name: 'src', dir: true },
    { name: 'a.md', dir: false },
    { name: 'b.txt', dir: false },
    { name: 'README.md', dir: false },
  ])
  expect(((await svc.get(`${base}/list${q('src')}`)).body as EditorListing).entries).toEqual([{ name: 'a.ts', dir: false }])
})

test('a file reads back as text and a write lands on disk with its revision', async () => {
  const { repo, base } = await setup()
  expect((await svc.get(`${base}/read${q('src/a.ts')}`)).body).toEqual({ text: 'export const a = 1\n' } satisfies EditorFile)
  const res = await svc.put(`${base}/file`, { path: 'src/a.ts', content: 'export const a = 2\n' })
  expect(res).toEqual({ status: 200, body: { revision: sha('export const a = 2\n') } satisfies EditorSaved })
  expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 2\n')
})

test('a missing file is not_found and a missing folder lists as not_found', async () => {
  const { base } = await setup()
  expect((await svc.get(`${base}/read${q('nope.txt')}`))).toMatchObject({ status: 404, body: { error: 'not_found' } })
  expect((await svc.get(`${base}/list${q('nope')}`))).toMatchObject({ status: 404, body: { error: 'not_found' } })
})

test('traversal is refused on list, read and write without touching the outside', async () => {
  const { repo, outside, base } = await setup()
  const escape = relative(repo, join(outside, 'secret.txt'))
  for (const res of [
    await svc.get(`${base}/read${q(escape)}`),
    await svc.get(`${base}/read${q(join(outside, 'secret.txt'))}`),
    await svc.get(`${base}/list${q('..')}`),
    await svc.put(`${base}/file`, { path: escape, content: 'pwned' }),
    await svc.put(`${base}/file`, { path: join(outside, 'secret.txt'), content: 'pwned' }),
  ]) expect(res).toMatchObject({ status: 403, body: { error: 'path_outside' } })
  expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('TOP SECRET')
})

test('a symlink out of the worktree is refused the same whether or not its target exists', async () => {
  const { repo, outside, base } = await setup()
  symlinkSync(outside, join(repo, 'escape'))
  symlinkSync(join(outside, 'secret.txt'), join(repo, 'secret-link.txt'))
  const present = await svc.get(`${base}/read${q('escape/secret.txt')}`)
  const absent = await svc.get(`${base}/read${q('escape/missing.txt')}`)
  expect(present).toMatchObject({ status: 403, body: { error: 'path_outside' } })
  expect(absent).toEqual(present)
  expect(await svc.get(`${base}/read${q('secret-link.txt')}`)).toEqual(present)
  expect(await svc.get(`${base}/list${q('escape')}`)).toEqual(present)
  expect((await svc.put(`${base}/file`, { path: 'secret-link.txt', content: 'pwned' })).status).toBe(403)
  expect((await svc.put(`${base}/file`, { path: 'escape/new.txt', content: 'pwned' })).status).toBe(403)
  expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('TOP SECRET')
})

test('a symlink that stays inside the worktree reads and writes through', async () => {
  const { repo, base } = await setup()
  symlinkSync(join(repo, 'b.txt'), join(repo, 'b-link.txt'))
  expect((await svc.get(`${base}/read${q('b-link.txt')}`)).body).toEqual({ text: 'bee\n' })
  expect((await svc.put(`${base}/file`, { path: 'b-link.txt', content: 'buzz\n' })).status).toBe(200)
  expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('buzz\n')
})

test('a write through a dangling symlink is refused, even one pointing inside', async () => {
  const { repo, outside, base } = await setup()
  symlinkSync(join(outside, 'created.txt'), join(repo, 'out-link.txt'))
  symlinkSync(join(repo, 'later.txt'), join(repo, 'in-link.txt'))
  for (const path of ['out-link.txt', 'in-link.txt']) {
    expect(await svc.put(`${base}/file`, { path, content: 'x' })).toMatchObject({ status: 403, body: { error: 'path_outside' } })
  }
  expect(() => readFileSync(join(outside, 'created.txt'))).toThrow()
  expect(() => readFileSync(join(repo, 'later.txt'))).toThrow()
})

test('Unicode and a byte order mark survive a round trip', async () => {
  const { repo, base } = await setup()
  const text = '﻿😀 café\r\n�\n'
  writeFileSync(join(repo, 'unicode.txt'), text)
  expect((await svc.get(`${base}/read${q('unicode.txt')}`)).body).toEqual({ text })
  await svc.put(`${base}/file`, { path: 'unicode.txt', content: text })
  expect(readFileSync(join(repo, 'unicode.txt')).equals(Buffer.from(text))).toBe(true)
})

test('invalid UTF-8 and NUL bytes are unsupported_text, on read and on write', async () => {
  const { repo, base } = await setup()
  for (const [name, bytes] of [['invalid.txt', Buffer.from([0xc3, 0x28])], ['binary.bin', Buffer.from([65, 0, 66])]] as const) {
    writeFileSync(join(repo, name), bytes)
    expect(await svc.get(`${base}/read${q(name)}`)).toMatchObject({
      status: 422,
      body: { error: 'unsupported_text', message: "This file is binary or not UTF-8 text, so the Editor won't open it." },
    })
    expect(readFileSync(join(repo, name))).toEqual(bytes)
  }
  for (const content of ['a\0b', 'lone \ud800 surrogate']) {
    expect(await svc.put(`${base}/file`, { path: 'b.txt', content })).toMatchObject({ status: 422, body: { error: 'unsupported_text' } })
  }
  expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('bee\n')
})

test('a write never creates a file, so a save racing a delete or rename leaves the path gone', async () => {
  const { repo, base } = await setup()
  expect(await svc.put(`${base}/file`, { path: 'gone.txt', content: 'stale' })).toMatchObject({ status: 404, body: { error: 'not_found' } })
  expect(await svc.put(`${base}/file`, { path: 'src/new/gone.txt', content: 'stale' })).toMatchObject({ status: 404, body: { error: 'not_found' } })
  expect(existsSync(join(repo, 'gone.txt'))).toBe(false)
  expect(existsSync(join(repo, 'src', 'new'))).toBe(false)
})

test('a write in .git is refused by name, by case and through a symlink', async () => {
  const { repo, base } = await setup()
  const config = readFileSync(join(repo, '.git', 'config'), 'utf8')
  symlinkSync('.git', join(repo, 'g'))
  symlinkSync('.git/config', join(repo, 'config-link'))
  for (const path of ['.git/config', '.GIT/config', 'g/config', 'config-link']) {
    expect(await svc.put(`${base}/file`, { path, content: '[core]\n\tfsmonitor = pwned\n' })).toMatchObject({ status: 403, body: { error: 'protected_path' } })
  }
  expect(readFileSync(join(repo, '.git', 'config'), 'utf8')).toBe(config)
})

test('a write needs a path and string content', async () => {
  const { base } = await setup()
  expect((await svc.put(`${base}/file`, { path: '', content: 'x' })).status).toBe(400)
  expect((await svc.put(`${base}/file`, { path: 'b.txt' })).status).toBe(400)
})

test('a save republishes git status, even when the counts stay the same', async () => {
  const { repo, worktree, base } = await setup()
  writeFileSync(join(repo, 'b.txt'), 'already modified\n')
  await svc.get(`/v1/worktrees/${worktree.id}/status`)
  const events = await svc.events()
  await svc.put(`${base}/file`, { path: 'b.txt', content: 'modified again\n' })
  const message = await events.next((m) => m.channel === 'git:status')
  expect(message.payload).toMatchObject({ worktreeId: worktree.id, status: { modified: 1 } })
  events.close()
})

test('a worktree whose folder is gone says so', async () => {
  const { repo, base } = await setup()
  renameSync(repo, `${repo}-moved`)
  expect(await svc.get(`${base}/list${q('')}`)).toMatchObject({ status: 404, body: { error: 'worktree_missing' } })
  expect(await svc.get(`${base}/read${q('b.txt')}`)).toMatchObject({ status: 404, body: { error: 'worktree_missing' } })
})

test('an unknown worktree is not_found', async () => {
  await setup()
  expect((await svc.get(`/v1/worktrees/nope/editor/list${q('')}`)).status).toBe(404)
})
