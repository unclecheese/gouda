import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { LineMarkers, LineRange } from '@gouda/plugin-editor/contract/markers.ts'
import { editorPlugin } from '@gouda/plugin-editor/server/plugin.ts'
import { git } from '@gouda/server/test/repos.ts'
import { bootGitHub, widgetsProject } from './support.ts'
import { stubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('')
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** The file as the pull request leaves it: line 3 changed, two lines after line 6 and one at the end. */
const pulled = lines(10).replace('line 3\n', 'line three\n').replace('line 6\n', 'line 6\npr a\npr b\n') + 'pr end\n'

/**
 * acme/widgets' primary worktree, on a branch whose pull request #7 changes `src/a.ts`. GitHub's patch
 * is git's own diff of the pull with three lines of context, from its first hunk on, as GitHub serves it.
 */
async function setup(options: { headSha?: (head: string) => string; patch?: boolean } = {}) {
  env = await bootGitHub({ plugins: (github) => [editorPlugin({ markers: [github.lineMarkers] })] })
  const { repo, project } = await widgetsProject(env.svc)
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), lines(10))
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'base')
  const base = git(repo, 'rev-parse', 'HEAD')
  writeFileSync(join(repo, 'src', 'a.ts'), pulled)
  git(repo, 'commit', '-qam', 'pull')
  const head = git(repo, 'rev-parse', 'HEAD')
  const patch = git(repo, 'diff', base, head, '--', 'src/a.ts').replace(/^[\s\S]*?(?=^@@)/m, '')

  env.gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Widgets', state: 'open', head: 'main' }])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefName: 'main', headRefOid: options.headSha?.(head) ?? head }))
  env.gh.state.files.set('acme/widgets#7', [
    { filename: 'src/a.ts', status: 'modified', additions: 4, deletions: 1, sha: null, patch: options.patch === false ? undefined : patch },
  ])
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})

  const markersOf = async (path = 'src/a.ts') => {
    const text = readFileSync(join(repo, path), 'utf8')
    const res = await env.svc.get(`/v1/worktrees/${worktree.id}/editor/line-markers?path=${encodeURIComponent(path)}&revision=${sha(text)}`)
    expect(res.status).toBe(200)
    return res.body as LineMarkers
  }
  const pullRequest = async (path?: string): Promise<LineRange[] | undefined> =>
    (await markersOf(path)).markers.find((set) => set.kind === 'pull-request')?.ranges
  const edit = (text: string) => writeFileSync(join(repo, 'src', 'a.ts'), text)
  return { repo, markersOf, pullRequest, edit }
}

test("the pull request's changed lines are marked, apart from the uncommitted ones", async () => {
  const { markersOf } = await setup()
  expect((await markersOf()).markers).toEqual([
    { kind: 'uncommitted', ranges: [] },
    { kind: 'pull-request', ranges: [{ from: 3, to: 3 }, { from: 7, to: 8 }, { from: 13, to: 13 }] },
  ])
})

test('a local commit after the pull request shifts its lines without joining it', async () => {
  const { repo, pullRequest, edit } = await setup()
  edit(`local 1\nlocal 2\n${pulled}`)
  git(repo, 'commit', '-qam', 'local')
  expect(await pullRequest()).toEqual([{ from: 5, to: 5 }, { from: 9, to: 10 }, { from: 15, to: 15 }])
})

test('uncommitted edits shift, replace and drop pull request lines', async () => {
  const { pullRequest, edit } = await setup()
  edit(`new\n${pulled}`)
  expect(await pullRequest()).toEqual([{ from: 4, to: 4 }, { from: 8, to: 9 }, { from: 14, to: 14 }])
  edit(pulled.replace('line three\n', 'one\ntwo\n'))
  expect(await pullRequest()).toEqual([{ from: 3, to: 4 }, { from: 8, to: 9 }, { from: 14, to: 14 }])
  edit(pulled.replace('pr a\npr b\n', '').replace('pr end\n', ''))
  expect(await pullRequest()).toEqual([{ from: 3, to: 3 }])
})

test('a pull request whose head commit is not in the worktree marks nothing', async () => {
  const { pullRequest } = await setup({ headSha: () => 'f'.repeat(40) })
  expect(await pullRequest()).toEqual([])
})

test('a file outside the pull request, or one GitHub sends no patch for, marks nothing', async () => {
  const { pullRequest } = await setup({ patch: false })
  expect(await pullRequest()).toEqual([])
  expect(await pullRequest('README.md')).toEqual([])
})

test('a worktree without a pull request has no pull request lines, and asks GitHub nothing', async () => {
  const { pullRequest } = await setup()
  env.gh.state.pulls.set('acme/widgets', [])
  await env.svc.post('/v1/github/sync', {})
  const before = env.gh.state.requests.length
  expect(await pullRequest()).toEqual([])
  expect(env.gh.state.requests.length).toBe(before)
})

test('the pull request is read from the mirror once fetched', async () => {
  const { pullRequest } = await setup()
  await pullRequest()
  const before = env.gh.state.requests.filter((r) => r.path === '/graphql' || r.path.includes('/files')).length
  env.clock.now += 10_000
  await pullRequest()
  expect(env.gh.state.requests.filter((r) => r.path === '/graphql' || r.path.includes('/files')).length).toBe(before)
})
