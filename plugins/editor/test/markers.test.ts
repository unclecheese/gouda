import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { LineMarkers } from '../src/contract/markers.ts'
import { addedLineRanges, translateLineRanges } from '../src/server/markers.ts'
import { editorPlugin, type LineMarkerProvider } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('')
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

async function setup(markers?: LineMarkerProvider[]) {
  svc = await bootService({ plugins: [editorPlugin({ markers })] })
  const repo = await initRepo()
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), lines(10))
  writeFileSync(join(repo, '.gitignore'), '.env\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const markersOf = async (path: string, revision = sha(readFileSync(join(repo, path), 'utf8'))) =>
    svc.get(`/v1/worktrees/${worktree.id}/editor/line-markers?path=${encodeURIComponent(path)}&revision=${revision}`)
  return { repo, worktree, markersOf }
}

const uncommitted = (text: string, ranges: LineMarkers['markers'][number]['ranges']): LineMarkers => ({
  revision: sha(text),
  markers: [{ kind: 'uncommitted', ranges }],
})

test('a committed file has no uncommitted lines', async () => {
  const { markersOf } = await setup()
  expect(await markersOf('src/a.ts')).toEqual({ status: 200, body: uncommitted(lines(10), []) })
})

test('changed and inserted lines are uncommitted, and a pure deletion marks nothing', async () => {
  const { repo, markersOf } = await setup()
  const text = lines(10).replace('line 2\n', 'line two\n').replace('line 5\n', 'line 5\nnew a\nnew b\n').replace('line 8\n', '')
  writeFileSync(join(repo, 'src', 'a.ts'), text)
  expect((await markersOf('src/a.ts')).body).toEqual(uncommitted(text, [{ from: 2, to: 2 }, { from: 6, to: 7 }]))
})

test('staged changes are still uncommitted', async () => {
  const { repo, markersOf } = await setup()
  const text = lines(10).replace('line 3\n', 'staged\n')
  writeFileSync(join(repo, 'src', 'a.ts'), text)
  git(repo, 'add', 'src/a.ts')
  expect((await markersOf('src/a.ts')).body).toEqual(uncommitted(text, [{ from: 3, to: 3 }]))
})

test('an untracked file is uncommitted throughout, an empty or ignored one has nothing to mark', async () => {
  const { repo, markersOf } = await setup()
  writeFileSync(join(repo, 'new file.ts'), 'one\ntwo\nthree')
  writeFileSync(join(repo, 'empty.ts'), '')
  writeFileSync(join(repo, '.env'), 'SECRET=1\n')
  expect((await markersOf('new file.ts')).body).toEqual(uncommitted('one\ntwo\nthree', [{ from: 1, to: 3 }]))
  expect((await markersOf('empty.ts')).body).toEqual(uncommitted('', []))
  expect((await markersOf('.env')).body).toEqual(uncommitted('SECRET=1\n', []))
})

test('a path with glob characters is read literally', async () => {
  const { repo, markersOf } = await setup()
  writeFileSync(join(repo, '[a].ts'), 'x\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'glob')
  writeFileSync(join(repo, '[a].ts'), 'x\ny\n')
  expect((await markersOf('[a].ts')).body).toEqual(uncommitted('x\ny\n', [{ from: 2, to: 2 }]))
})

test('a revision that is not the text on disk returns no markers', async () => {
  const { repo, markersOf } = await setup()
  writeFileSync(join(repo, 'src', 'a.ts'), 'changed\n')
  expect((await markersOf('src/a.ts', sha(lines(10)))).body).toEqual({ revision: null, markers: [] } satisfies LineMarkers)
  expect((await markersOf('missing.ts', sha(''))).body).toEqual({ revision: null, markers: [] })
})

test('markers need a well-formed revision and a path inside the worktree', async () => {
  const { repo, worktree, markersOf } = await setup()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-outside-')))
  writeFileSync(join(outside, 'secret.txt'), 'TOP SECRET')
  symlinkSync(join(outside, 'secret.txt'), join(repo, 'secret-link.txt'))
  const base = `/v1/worktrees/${worktree.id}/editor/line-markers`
  expect(await svc.get(`${base}?path=src%2Fa.ts`)).toMatchObject({ status: 400, body: { error: 'invalid_revision' } })
  expect(await svc.get(`${base}?path=src%2Fa.ts&revision=nope`)).toMatchObject({ status: 400, body: { error: 'invalid_revision' } })
  expect(await markersOf('secret-link.txt', sha('TOP SECRET'))).toMatchObject({ status: 403, body: { error: 'path_outside' } })
  expect(await markersOf('../x', sha(''))).toMatchObject({ status: 403, body: { error: 'path_outside' } })
})

test.each([
  ['a write', (path: string) => writeFileSync(path, 'other\n')],
  ['a write of the same text', (path: string) => writeFileSync(path, readFileSync(path))],
  ['a replacement with the same text', (path: string) => {
    const text = readFileSync(path)
    unlinkSync(path)
    writeFileSync(path, text)
  }],
])('%s while markers are worked out returns none, and a retry gets them', async (_name, race) => {
  let racing = true
  const { repo, markersOf } = await setup([{
    kind: 'uncommitted',
    ranges: async (_worktree, path) => {
      if (racing) race(join(repo, path))
      return [{ from: 1, to: 1 }]
    },
  }])
  expect((await markersOf('src/a.ts', sha(lines(10)))).body).toEqual({ revision: null, markers: [] })
  racing = false
  const text = readFileSync(join(repo, 'src', 'a.ts'), 'utf8')
  expect((await markersOf('src/a.ts')).body).toEqual({ revision: sha(text), markers: [{ kind: 'uncommitted', ranges: expect.arrayContaining([{ from: 1, to: 1 }]) }] })
})

test('providers of a kind are merged, and one that fails leaves the others', async () => {
  const { markersOf } = await setup([
    { kind: 'uncommitted', ranges: async () => [{ from: 4, to: 5 }, { from: 2, to: 3 }, { from: 9, to: 9 }] },
    { kind: 'uncommitted', ranges: async () => { throw new Error('unavailable') } },
  ])
  expect((await markersOf('src/a.ts')).body).toEqual(uncommitted(lines(10), [{ from: 2, to: 5 }, { from: 9, to: 9 }]))
})

test('a patch with context adds only its + lines, a new file adds them all, and a deleted file none', () => {
  expect(addedLineRanges('@@ -1,4 +1,5 @@\n a\n-b\n+B\n+C\n c\n d\n@@ -10,2 +11,2 @@\n j\n-k\n\\ No newline at end of file\n+k\n')).toEqual([{ from: 2, to: 3 }, { from: 12, to: 12 }])
  expect(addedLineRanges('@@ -0,0 +1,2 @@\n+one\n+two')).toEqual([{ from: 1, to: 2 }])
  expect(addedLineRanges('@@ -1,2 +0,0 @@\n-one\n-two')).toEqual([])
})

test('lines carried through a diff shift past insertions and deletions at either end', () => {
  const marked = [{ from: 1, to: 1 }, { from: 4, to: 5 }]
  expect(translateLineRanges(marked, '@@ -0,0 +1,2 @@\n+x\n+y')).toEqual([{ from: 3, to: 3 }, { from: 6, to: 7 }])
  expect(translateLineRanges(marked, '@@ -1 +0,0 @@\n-line 1')).toEqual([{ from: 3, to: 4 }])
  expect(translateLineRanges(marked, '@@ -4,2 +4 @@\n-line 4\n-line 5\n+both')).toEqual([{ from: 1, to: 1 }, { from: 4, to: 4 }])
  expect(translateLineRanges(marked, '@@ -2,0 +3 @@\n+x\n@@ -5,0 +7,2 @@\n+y\n+z')).toEqual([{ from: 1, to: 1 }, { from: 5, to: 6 }])
  expect(translateLineRanges(marked, '')).toEqual(marked)
})
