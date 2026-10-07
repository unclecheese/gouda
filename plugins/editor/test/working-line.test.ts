import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { translateLine } from '../src/server/markers.ts'
import { editorPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('')

async function setup() {
  svc = await bootService({ plugins: [editorPlugin()] })
  const repo = await initRepo()
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), lines(10))
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const workingLine = async (line: number | string, from: string, path = 'src/a.ts') =>
    svc.get(`/v1/worktrees/${worktree.id}/editor/working-line?path=${encodeURIComponent(path)}&line=${line}&from=${from}`)
  return { repo, worktree, workingLine }
}

test("a commit's line is carried past later commits and uncommitted edits onto the file on disk", async () => {
  const { repo, workingLine } = await setup()
  const pulled = git(repo, 'rev-parse', 'HEAD')
  writeFileSync(join(repo, 'src', 'a.ts'), `top a\ntop b\n${lines(10)}`)
  git(repo, 'commit', '-qam', 'local')
  writeFileSync(join(repo, 'src', 'a.ts'), `top a\ntop b\n${lines(10).replace('line 2\n', '')}`)
  expect(await workingLine(5, pulled)).toEqual({ status: 200, body: { line: 6 } })
  expect(await workingLine(1, pulled)).toEqual({ status: 200, body: { line: 3 } })
})

test("an index line is carried past the working tree's unstaged edits", async () => {
  const { repo, workingLine } = await setup()
  writeFileSync(join(repo, 'src', 'a.ts'), lines(10).replace('line 4\n', 'staged\n'))
  git(repo, 'add', 'src/a.ts')
  writeFileSync(join(repo, 'src', 'a.ts'), `unstaged\n${lines(10).replace('line 4\n', 'staged\n')}`)
  expect((await workingLine(4, 'index')).body).toEqual({ line: 5 })
})

test('a line the working tree deleted opens where it used to be, and a changed one at its block', () => {
  const patch = '@@ -3,2 +2,0 @@\n-line 3\n-line 4\n@@ -8 +6,2 @@\n-line 8\n+eight\n+more\n'
  expect(translateLine(4, patch)).toBe(3)
  expect(translateLine(8, patch)).toBe(6)
  expect(translateLine(9, patch)).toBe(8)
  expect(translateLine(2, patch)).toBe(2)
  expect(translateLine(1, '@@ -1 +0,0 @@\n-line 1\n')).toBe(1)
})

test("a commit that isn't in the repository leaves the line as it is", async () => {
  const { repo, workingLine } = await setup()
  writeFileSync(join(repo, 'src', 'a.ts'), `top\n${lines(10)}`)
  expect((await workingLine(5, 'f'.repeat(40))).body).toEqual({ line: 5 })
})

test('a working line needs a positive line, a commit or the index, and a path inside the worktree', async () => {
  const { workingLine } = await setup()
  expect((await workingLine(0, 'index')).status).toBe(400)
  expect((await workingLine('x', 'index')).status).toBe(400)
  expect((await workingLine(1, 'HEAD')).status).toBe(400)
  expect((await workingLine(1, 'index', '../outside.ts')).status).toBe(403)
})
