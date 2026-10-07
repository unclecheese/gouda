import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { SearchResult } from '../src/contract/search.ts'
import { editorPlugin, type EditorPluginOptions } from '../src/server/plugin.ts'
import { ripgrepArgs, runRipgrep } from '../src/server/search.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup(options: EditorPluginOptions = {}) {
  svc = await bootService({ plugins: [editorPlugin(options)] })
  const repo = await initRepo()
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const Needle = 1\nconst needles = [Needle]\n')
  writeFileSync(join(repo, 'b.txt'), 'a needle in a haystack\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, search: `/v1/worktrees/${worktree.id}/editor/search` }
}

const sorted = (result: SearchResult) => ({ ...result, files: [...result.files].sort((a, b) => a.path.localeCompare(b.path)) })

/** A stand-in for ripgrep that records its pid and never finishes, ignoring SIGTERM. */
function hangingRipgrep() {
  const dir = mkdtempSync(join(tmpdir(), 'gouda-rg-'))
  const script = join(dir, 'rg')
  const pidFile = join(dir, 'pid')
  writeFileSync(script, `#!/bin/sh\ntrap '' TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 1; done\n`)
  chmodSync(script, 0o755)
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const recorded = () => Number(readFileSync(pidFile, { encoding: 'utf8', flag: 'a+' }).trim()) || null
  const started = () => waitFor(async () => recorded())
  const exited = (pid: number) => waitFor(async () => !alive(pid))
  return { script, recorded, started, alive, exited }
}

test('a search is case-insensitive and literal by default, one hit per line grouped per file, with 1-based columns', async () => {
  const { search } = await setup()
  const res = await svc.post(search, { query: 'needle' })
  expect(res.status).toBe(200)
  expect(sorted(res.body as SearchResult)).toEqual({
    truncated: false,
    files: [
      { path: 'b.txt', hits: [{ line: 1, matches: [{ col: 3, endCol: 9 }], preview: 'a needle in a haystack' }] },
      {
        path: 'src/a.ts',
        hits: [
          { line: 1, matches: [{ col: 14, endCol: 20 }], preview: 'export const Needle = 1' },
          { line: 2, matches: [{ col: 7, endCol: 13 }, { col: 18, endCol: 24 }], preview: 'const needles = [Needle]' },
        ],
      },
    ],
  })
})

test('match case, whole word and regex narrow the search', async () => {
  const { search } = await setup()
  const hits = async (opts: object, query = 'Needle') =>
    sorted((await svc.post(search, { query, opts })).body as SearchResult).files.flatMap((f) => f.hits.flatMap((h) => h.matches.map((m) => `${f.path}:${h.line}:${m.col}`)))
  expect(await hits({ caseSensitive: true })).toEqual(['src/a.ts:1:14', 'src/a.ts:2:18'])
  expect(await hits({ wholeWord: true }, 'needle')).toEqual(['b.txt:1:3', 'src/a.ts:1:14', 'src/a.ts:2:18'])
  expect(await hits({}, 'need.e')).toEqual([])
  expect(await hits({ regex: true, caseSensitive: true }, 'need.es?')).toEqual(['b.txt:1:3', 'src/a.ts:2:7'])
})

test('columns count UTF-16 code units, not bytes', async () => {
  const { repo, search } = await setup()
  writeFileSync(join(repo, 'emoji.txt'), '🙂 café needle\n')
  const result = (await svc.post(search, { query: 'needle', opts: { caseSensitive: true } })).body as SearchResult
  expect(result.files.find((f) => f.path === 'emoji.txt')?.hits).toEqual([{ line: 1, matches: [{ col: 9, endCol: 15 }], preview: '🙂 café needle' }])
})

test('a search stops at 2000 matches and says it was truncated', async () => {
  const { repo, search } = await setup()
  writeFileSync(join(repo, 'many.txt'), 'zebra\n'.repeat(2500))
  const result = (await svc.post(search, { query: 'zebra' })).body as SearchResult
  expect(result.truncated).toBe(true)
  expect(result.files.flatMap((f) => f.hits)).toHaveLength(2000)
})

test('previews are cut to 300 characters', async () => {
  const { repo, search } = await setup()
  writeFileSync(join(repo, 'long.txt'), `${'x'.repeat(400)}needle\n`)
  const hit = ((await svc.post(search, { query: 'needle' })).body as SearchResult).files.find((f) => f.path === 'long.txt')!.hits[0]!
  expect(hit).toEqual({ line: 1, matches: [{ col: 401, endCol: 407 }], preview: 'x'.repeat(300) })
})

test('ignored files are not searched, untracked ones are', async () => {
  const { repo, search } = await setup()
  writeFileSync(join(repo, '.gitignore'), 'dist/\n')
  mkdirSync(join(repo, 'dist'))
  writeFileSync(join(repo, 'dist', 'out.js'), 'needle\n')
  writeFileSync(join(repo, 'new.txt'), 'needle\n')
  const paths = ((await svc.post(search, { query: 'needle' })).body as SearchResult).files.map((f) => f.path)
  expect(paths).toContain('new.txt')
  expect(paths).not.toContain('dist/out.js')
})

test('a regex that does not parse is invalid_query', async () => {
  const { search } = await setup()
  expect(await svc.post(search, { query: '(', opts: { regex: true } })).toMatchObject({ status: 400, body: { error: 'invalid_query' } })
  expect((await svc.post(search, { query: '(' })).status).toBe(200)
})

test('a blank query finds nothing and a missing one is refused', async () => {
  const { search } = await setup()
  expect(await svc.post(search, { query: '  ' })).toEqual({ status: 200, body: { files: [], truncated: false } })
  expect((await svc.post(search, {})).status).toBe(400)
})

test('a search that runs too long is a timeout, and ripgrep is killed even if it ignores SIGTERM', async () => {
  const rg = hangingRipgrep()
  const { search } = await setup({ ripgrep: rg.script, searchTimeoutMs: 3000 })
  expect(await svc.post(search, { query: 'needle' })).toMatchObject({ status: 504, body: { error: 'timeout' } })
  // On a loaded machine the search can time out before the stand-in gets to record its pid, and then it can't have outlived the search either.
  const pid = rg.recorded()
  expect(pid !== null && rg.alive(pid)).toBe(false)
})

test('a request that goes away cancels its search', async () => {
  const rg = hangingRipgrep()
  const { search } = await setup({ ripgrep: rg.script })
  const controller = new AbortController()
  const request = fetch(svc.url + search, {
    method: 'POST',
    headers: { authorization: `Bearer ${svc.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'needle' }),
    signal: controller.signal,
  }).catch(() => null)
  const pid = await rg.started()
  controller.abort()
  await request
  await rg.exited(pid)
})

test('an aborted run rejects as cancelled once ripgrep has exited', async () => {
  const rg = hangingRipgrep()
  const controller = new AbortController()
  const run = runRipgrep(tmpdir(), ripgrepArgs('needle'), { executable: rg.script, signal: controller.signal }).catch((error: unknown) => error)
  const pid = await rg.started()
  controller.abort()
  expect(await run).toMatchObject({ code: 'cancelled' })
  expect(rg.alive(pid)).toBe(false)
})
