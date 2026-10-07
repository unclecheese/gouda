import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { PullFiles } from '../src/contract.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { bootGitHub, PR } from './support.ts'
import { stubDetail, type StubFile } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

const file = (n: number, extra: Partial<StubFile> = {}): StubFile => ({ filename: `src/f${n}.ts`, status: 'modified', additions: 1, deletions: 1, sha: `${n}`.padStart(40, '0'), patch: `@@ -1 +1 @@\n-old${n}\n+new${n}`, ...extra })
const files = async (query = '') => (await env.svc.get(`${PR}/7/files${query}`)).body as PullFiles

test('files come 100 a page, with their patches, and say when the list is complete', async () => {
  env = await bootGitHub()
  env.gh.state.files.set('acme/widgets#7', Array.from({ length: 150 }, (_, i) => file(i)))
  env.gh.state.files.get('acme/widgets#7')![3] = file(3, { filename: 'img.png', status: 'added', patch: undefined })
  const body = await files()
  expect(body.completeness).toEqual({ kind: 'complete' })
  expect(body.files).toHaveLength(150)
  expect(body.files[0]).toEqual({ path: 'src/f0.ts', status: 'modified', additions: 1, deletions: 1, sha: '0'.repeat(40), viewed: false, patch: '@@ -1 +1 @@\n-old0\n+new0' })
  expect(body.files[3]).toMatchObject({ path: 'img.png', status: 'added', patch: null })
  expect(env.gh.state.requests.filter((r) => r.path.includes('/files?')).map((r) => r.path)).toEqual([
    '/repos/acme/widgets/pulls/7/files?per_page=100&page=1',
    '/repos/acme/widgets/pulls/7/files?per_page=100&page=2',
  ])
})

test('a list GitHub capped at 3000 files is reported incomplete', async () => {
  env = await bootGitHub()
  env.gh.state.files.set('acme/widgets#7', Array.from({ length: 3100 }, (_, i) => file(i, { patch: undefined })))
  env.gh.state.changedFiles.set('acme/widgets#7', 3100)
  const body = await files()
  expect(body.files).toHaveLength(3000)
  expect(body.completeness).toEqual({ kind: 'incomplete', received: 3000, reportedTotal: 3100, limit: 3000 })
  expect(env.gh.state.requests.filter((r) => r.path.includes('/files?'))).toHaveLength(30)
})

test('the same patch is stored once, and the mirror serves files until they go stale', async () => {
  env = await bootGitHub()
  env.gh.state.files.set('acme/widgets#7', [file(1), file(2, { patch: '@@ -1 +1 @@\n-old1\n+new1' })])
  await files()
  const calls = env.gh.state.requests.length
  env.clock.now += 10_000
  expect((await files()).files.map((f) => f.patch)).toEqual(['@@ -1 +1 @@\n-old1\n+new1', '@@ -1 +1 @@\n-old1\n+new1'])
  expect(env.gh.state.requests.length).toBe(calls)
})

test('a full blob is fetched by sha for expanding the lines between hunks', async () => {
  env = await bootGitHub()
  const sha = 'a'.repeat(40)
  env.gh.state.blobs.set(sha, 'one\ntwo\nthree\n')
  expect((await env.svc.get(`/v1/github/repos/acme/widgets/blobs/${sha}`)).body).toEqual({ text: 'one\ntwo\nthree\n' })
  expect((await env.svc.get(`/v1/github/repos/acme/widgets/blobs/${sha}`)).body).toEqual({ text: 'one\ntwo\nthree\n' })
  expect(env.gh.state.requests.filter((r) => r.path.includes('/git/blobs/'))).toHaveLength(1)
  expect((await env.svc.get('/v1/github/repos/acme/widgets/blobs/--upload-pack')).status).toBe(400)
})

test('viewed files are kept locally and survive a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-github-'))
  env = await bootGitHub({ dataDir })
  env.gh.state.files.set('acme/widgets#7', [file(1), file(2)])
  await files()
  const events = await env.svc.events()
  const before = env.gh.state.requests.length
  expect((await env.svc.post(`${PR}/7/viewed`, { path: 'src/f2.ts', viewed: true })).body).toEqual({ path: 'src/f2.ts', viewed: true })
  await events.next((m) => m.channel === 'github:pr-synced')
  events.close()
  expect(env.gh.state.requests.length).toBe(before)
  const stub = env.gh
  await env.svc.close()
  env = await bootGitHub({ dataDir, stub })
  expect((await files()).files.map((f) => [f.path, f.viewed])).toEqual([['src/f1.ts', false], ['src/f2.ts', true]])
  await env.svc.post(`${PR}/7/viewed`, { path: 'src/f2.ts', viewed: false })
  expect((await files()).files.every((f) => !f.viewed)).toBe(true)
})

test('a new head commit makes the file list stale, and its refresh is announced', async () => {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefOid: 'one' }))
  env.gh.state.files.set('acme/widgets#7', [file(1)])
  await env.svc.get(`${PR}/7`)
  await files()
  env.gh.state.details.get('acme/widgets#7')!.headRefOid = 'two'
  env.gh.state.files.set('acme/widgets#7', [file(1), file(2)])
  await env.svc.get(`${PR}/7?force=1`)
  const events = await env.svc.events()
  expect((await files()).files).toHaveLength(1)
  await events.next((m) => m.channel === 'github:pr-synced')
  events.close()
  await waitFor(async () => (await files()).files.length === 2)
})
