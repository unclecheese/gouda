import { execFileSync } from 'node:child_process'
import { chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, test, vi } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { MAX_LOCAL_FILE_BYTES, type LocalFile } from '../src/contract/editor.ts'
import { editorPlugin } from '../src/server/plugin.ts'

/** Run just after the route resolves a path and just before it opens a file, standing in for another process changing it. */
let afterRealpath: ((path: string) => void) | null = null
let beforeOpen: ((path: string) => void) | null = null

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  const realpath = (async (path: string) => {
    const resolved = await fs.realpath(path)
    afterRealpath?.(resolved)
    return resolved
  }) as typeof fs.realpath
  const open: typeof fs.open = (path, ...rest) => {
    beforeOpen?.(String(path))
    return fs.open(path, ...rest)
  }
  return { ...fs, realpath, open, default: { ...fs, realpath, open } }
})

let svc: TestService
afterEach(async () => {
  afterRealpath = null
  beforeOpen = null
  await svc?.close()
})

async function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-home-')))
  svc = await bootService({ plugins: [editorPlugin()], env: { ...process.env, HOME: home } })
  const repo = await initRepo()
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1\n')
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-scratch-')))
  writeFileSync(join(scratch, 'query.sql'), 'select 1;\n')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const peek = (path: string) => svc.get(`/v1/worktrees/${worktree.id}/editor/local-file?path=${encodeURIComponent(path)}`)
  return { home, repo, scratch, worktree, peek }
}

test('a file outside the project reads with no worktree', async () => {
  const { scratch, peek } = await setup()
  const path = join(scratch, 'query.sql')
  const res = await peek(path)
  expect(res).toEqual({
    status: 200,
    body: { path, realPath: path, text: 'select 1;\n', size: 10, mtime: statSync(path).mtimeMs, inWorktree: null } satisfies LocalFile,
  })
})

test('a file inside a worktree says which one, and where in it', async () => {
  const { repo, worktree, peek } = await setup()
  const res = await peek(join(repo, 'src', 'a.ts'))
  expect(res.body).toMatchObject({ text: 'export const a = 1\n', inWorktree: worktree.id, relativePath: 'src/a.ts' })
})

test('a symlink resolves to its target, which decides the worktree', async () => {
  const { repo, scratch, worktree, peek } = await setup()
  const link = join(scratch, 'a-link.ts')
  symlinkSync(join(repo, 'src', 'a.ts'), link)
  expect((await peek(link)).body).toMatchObject({ path: link, realPath: join(repo, 'src', 'a.ts'), inWorktree: worktree.id, relativePath: 'src/a.ts' })
})

test('~/ expands to the home folder', async () => {
  const { home, peek } = await setup()
  writeFileSync(join(home, 'notes.md'), '# hi\n')
  expect((await peek('~/notes.md')).body).toMatchObject({ path: join(home, 'notes.md'), text: '# hi\n', inWorktree: null })
})

test('a relative path is refused', async () => {
  const { peek } = await setup()
  expect(await peek('src/a.ts')).toMatchObject({ status: 400, body: { error: 'invalid_path' } })
})

test('a missing file is not_found, through a dangling symlink too', async () => {
  const { scratch, peek } = await setup()
  symlinkSync(join(scratch, 'gone.sql'), join(scratch, 'dangling.sql'))
  expect(await peek(join(scratch, 'nope.sql'))).toMatchObject({ status: 404, body: { error: 'not_found' } })
  expect(await peek(join(scratch, 'dangling.sql'))).toMatchObject({ status: 404, body: { error: 'not_found' } })
})

test('directories and devices are not files', async () => {
  const { scratch, peek } = await setup()
  expect(await peek(scratch)).toMatchObject({ status: 422, body: { error: 'not_a_file', message: 'This is a folder, not a file.' } })
  expect(await peek('/dev/null')).toMatchObject({ status: 422, body: { error: 'not_a_file' } })
})

test('binary and non-UTF-8 files are refused', async () => {
  const { scratch, peek } = await setup()
  writeFileSync(join(scratch, 'blob.bin'), Buffer.from([65, 0, 66]))
  writeFileSync(join(scratch, 'latin1.txt'), Buffer.from([0xc3, 0x28]))
  for (const name of ['blob.bin', 'latin1.txt']) {
    expect(await peek(join(scratch, name))).toMatchObject({ status: 422, body: { error: 'unsupported_text' } })
  }
})

test('a file over the cap is refused, one at the cap reads', async () => {
  const { scratch, peek } = await setup()
  writeFileSync(join(scratch, 'big.txt'), 'x'.repeat(MAX_LOCAL_FILE_BYTES + 1))
  writeFileSync(join(scratch, 'edge.txt'), 'x'.repeat(MAX_LOCAL_FILE_BYTES))
  expect(await peek(join(scratch, 'big.txt'))).toMatchObject({ status: 422, body: { error: 'file_too_large' } })
  expect((await peek(join(scratch, 'edge.txt'))).status).toBe(200)
})

test.skipIf(process.getuid?.() === 0)('a file without read permission says so', async () => {
  const { scratch, peek } = await setup()
  const path = join(scratch, 'locked.sql')
  writeFileSync(path, 'secret')
  chmodSync(path, 0o000)
  expect(await peek(path)).toMatchObject({ status: 403, body: { error: 'unreadable' } })
})

test('a file swapped for a pipe just before it opens is refused rather than waited on', async () => {
  const { scratch, peek } = await setup()
  const path = join(scratch, 'query.sql')
  beforeOpen = (opened) => {
    if (opened !== path) return
    rmSync(path)
    execFileSync('mkfifo', [path])
  }
  const read = peek(path)
  try {
    expect(await Promise.race([read, sleep(2000).then(() => 'still waiting')])).toMatchObject({ status: 422, body: { error: 'not_a_file' } })
  } finally {
    // A read stuck on the pipe is let go, so the service can close.
    try {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK))
    } catch {}
    await read
  }
})

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

test('an image reads as its type with no text, its bytes served by local-image', async () => {
  const { scratch, worktree, peek } = await setup()
  const path = join(scratch, 'shot.png')
  writeFileSync(path, PNG)
  expect(await peek(path)).toEqual({
    status: 200,
    body: { path, realPath: path, text: '', size: PNG.length, mtime: statSync(path).mtimeMs, inWorktree: null, image: 'image/png' } satisfies LocalFile,
  })
  const res = await fetch(`${svc.url}/v1/worktrees/${worktree.id}/editor/local-image?path=${encodeURIComponent(path)}`, { headers: { authorization: `Bearer ${svc.token}` } })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('image/png')
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true)
})

test('local-image serves only images, and none from a credential folder', async () => {
  const { home, scratch, worktree } = await setup()
  mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, '.ssh', 'qr.png'), PNG)
  const image = (path: string) => svc.get(`/v1/worktrees/${worktree.id}/editor/local-image?path=${encodeURIComponent(path)}`)
  expect(await image(join(scratch, 'query.sql'))).toMatchObject({ status: 422, body: { error: 'unsupported_image' } })
  expect(await image('~/.ssh/qr.png')).toMatchObject(SENSITIVE)
})

const SENSITIVE = { status: 403, body: { error: 'sensitive_path', message: "Gouda doesn't show files from credential folders like ~/.ssh." } }

test('a key in ~/.ssh is refused directly, by ~/ and through a symlink elsewhere', async () => {
  const { home, scratch, peek } = await setup()
  mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, '.ssh', 'id_ed25519'), 'PRIVATE KEY')
  symlinkSync(join(home, '.ssh', 'id_ed25519'), join(scratch, 'harmless.txt'))
  for (const path of [join(home, '.ssh', 'id_ed25519'), '~/.ssh/id_ed25519', join(scratch, 'harmless.txt')]) {
    expect(await peek(path), path).toMatchObject(SENSITIVE)
  }
})

test('Gouda’s data folder is refused', async () => {
  const { peek } = await setup()
  writeFileSync(join(svc.dataDir, 'data.key'), 'KEY')
  expect(await peek(join(svc.dataDir, 'data.key'))).toMatchObject(SENSITIVE)
})

test('a .env file is refused outside the worktrees and shown inside one', async () => {
  const { repo, scratch, peek } = await setup()
  writeFileSync(join(scratch, '.env'), 'TOKEN=1\n')
  writeFileSync(join(scratch, '.env.example'), 'TOKEN=\n')
  writeFileSync(join(repo, '.env'), 'TOKEN=2\n')
  expect(await peek(join(scratch, '.env'))).toMatchObject(SENSITIVE)
  expect(await peek(join(scratch, '.env.example'))).toMatchObject({ status: 200, body: { text: 'TOKEN=\n' } })
  expect(await peek(join(repo, '.env'))).toMatchObject({ status: 200, body: { text: 'TOKEN=2\n' } })
})

test('home added as a project still refuses its credential folders', async () => {
  const home = await initRepo()
  svc = await bootService({ plugins: [editorPlugin()], env: { ...process.env, HOME: home } })
  mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'PRIVATE KEY')
  writeFileSync(join(home, '.ssh', 'qr.png'), 'PNG')
  writeFileSync(join(home, 'notes.md'), '# hi\n')
  const project = await addProject(svc, home)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const base = `/v1/worktrees/${worktree.id}/editor`
  expect(await svc.get(`${base}/local-file?path=${encodeURIComponent('~/.ssh/id_rsa')}`)).toMatchObject(SENSITIVE)
  expect((await svc.get(`${base}/local-file?path=${encodeURIComponent('~/notes.md')}`)).status).toBe(200)
  expect(await svc.get(`${base}/read?path=.ssh/id_rsa`)).toMatchObject(SENSITIVE)
  expect(await svc.get(`${base}/image?path=.ssh/qr.png`)).toMatchObject(SENSITIVE)
  expect(await svc.get(`${base}/working-line?path=.ssh/id_rsa&line=1&from=index`)).toMatchObject(SENSITIVE)
  expect(await svc.get(`${base}/line-markers?path=.ssh/id_rsa&revision=${'0'.repeat(64)}`)).toMatchObject(SENSITIVE)
  expect((await svc.get(`${base}/read?path=notes.md`)).status).toBe(200)
})

test('a dotfiles repo added as a project refuses its .ssh folder and what home links into it', async () => {
  const { home, repo, peek, worktree } = await setup()
  mkdirSync(join(repo, '.ssh'))
  mkdirSync(join(repo, 'aws'))
  writeFileSync(join(repo, '.ssh', 'id_rsa'), 'PRIVATE KEY')
  writeFileSync(join(repo, 'aws', 'credentials'), 'SECRET')
  symlinkSync(join(repo, 'aws'), join(home, '.aws'))
  const base = `/v1/worktrees/${worktree.id}/editor`
  expect(await peek(join(repo, '.ssh', 'id_rsa'))).toMatchObject(SENSITIVE)
  expect(await peek(join(repo, 'aws', 'credentials'))).toMatchObject(SENSITIVE)
  expect(await svc.get(`${base}/read?path=.ssh/id_rsa`)).toMatchObject(SENSITIVE)
  expect(await svc.get(`${base}/read?path=aws/credentials`)).toMatchObject(SENSITIVE)
  expect((await svc.get(`${base}/read?path=src/a.ts`)).status).toBe(200)
})

test('a file swapped for a link to a key just before it opens is refused', async () => {
  const { home, scratch, peek } = await setup()
  mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, '.ssh', 'id_ed25519'), 'PRIVATE KEY')
  const path = join(scratch, 'query.sql')
  beforeOpen = (opened) => {
    if (opened !== path) return
    rmSync(path)
    symlinkSync(join(home, '.ssh', 'id_ed25519'), path)
  }
  expect(await peek(path)).toMatchObject(SENSITIVE)
})

test('a file swapped for a link to a key just after its path resolves is refused', async () => {
  const { home, scratch, peek } = await setup()
  mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, '.ssh', 'id_ed25519'), 'PRIVATE KEY')
  const path = join(scratch, 'query.sql')
  afterRealpath = (resolved) => {
    if (resolved !== path) return
    afterRealpath = null
    rmSync(path)
    symlinkSync(join(home, '.ssh', 'id_ed25519'), path)
  }
  expect(await peek(path)).toMatchObject(SENSITIVE)
})
