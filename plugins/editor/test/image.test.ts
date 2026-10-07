import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { MAX_IMAGE_BYTES } from '../src/contract/image.ts'
import { editorPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

async function setup() {
  svc = await bootService({ plugins: [editorPlugin()] })
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, base: `/v1/worktrees/${worktree.id}/editor` }
}

const image = (base: string, path: string) =>
  fetch(`${svc.url}${base}/image?path=${encodeURIComponent(path)}`, { headers: { authorization: `Bearer ${svc.token}` } })

const failure = async (res: Response) => ({ status: res.status, error: ((await res.json()) as { error: string }).error })

test('an image comes back as its raw bytes with a fixed type, nosniff and no-store', async () => {
  const { repo, base } = await setup()
  mkdirSync(join(repo, 'assets'))
  writeFileSync(join(repo, 'assets', 'Logo.PNG'), PNG)
  const res = await image(base, 'assets/Logo.PNG')
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('image/png')
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  expect(res.headers.get('cache-control')).toBe('private, no-store')
  expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true)
})

test('each previewable extension has its own content type, whatever the bytes are', async () => {
  const { repo, base } = await setup()
  const types = {
    'a.png': 'image/png', 'a.jpg': 'image/jpeg', 'a.jpeg': 'image/jpeg', 'a.gif': 'image/gif', 'a.webp': 'image/webp',
    'a.avif': 'image/avif', 'a.bmp': 'image/bmp', 'a.ico': 'image/x-icon',
  }
  for (const name of Object.keys(types)) writeFileSync(join(repo, name), '<script>alert(1)</script>')
  for (const [name, type] of Object.entries(types)) expect((await image(base, name)).headers.get('content-type')).toBe(type)
})

test('SVG and other files are unsupported_image, so they open as text instead', async () => {
  const { repo, base } = await setup()
  writeFileSync(join(repo, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  expect(await failure(await image(base, 'icon.svg'))).toEqual({ status: 422, error: 'unsupported_image' })
  expect(await failure(await image(base, 'README.md'))).toEqual({ status: 422, error: 'unsupported_image' })
  expect((await svc.get(`${base}/read?path=icon.svg`)).body).toEqual({ text: '<svg xmlns="http://www.w3.org/2000/svg"/>' })
})

test('an image over 32 MiB is image_too_large, and one at the cap is served', async () => {
  const { repo, base } = await setup()
  writeFileSync(join(repo, 'big.png'), '')
  truncateSync(join(repo, 'big.png'), MAX_IMAGE_BYTES + 1)
  expect(await failure(await image(base, 'big.png'))).toEqual({ status: 422, error: 'image_too_large' })
  truncateSync(join(repo, 'big.png'), MAX_IMAGE_BYTES)
  const res = await image(base, 'big.png')
  expect(res.status).toBe(200)
  expect((await res.arrayBuffer()).byteLength).toBe(MAX_IMAGE_BYTES)
})

test('a missing image or a folder is not_found', async () => {
  const { repo, base } = await setup()
  mkdirSync(join(repo, 'folder.png'))
  expect(await failure(await image(base, 'nope.png'))).toEqual({ status: 404, error: 'not_found' })
  expect(await failure(await image(base, 'folder.png'))).toEqual({ status: 404, error: 'not_found' })
})

test('an image outside the worktree is refused, by traversal or a symlink, whether or not it exists', async () => {
  const { repo, base } = await setup()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-outside-')))
  writeFileSync(join(outside, 'secret.png'), PNG)
  symlinkSync(join(outside, 'secret.png'), join(repo, 'link.png'))
  symlinkSync(join(outside, 'gone.png'), join(repo, 'dangling.png'))
  for (const path of ['../secret.png', join(outside, 'secret.png'), 'link.png', 'dangling.png']) {
    expect(await failure(await image(base, path))).toEqual({ status: 403, error: 'path_outside' })
  }
})
