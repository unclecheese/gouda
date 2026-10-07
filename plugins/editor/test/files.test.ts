import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { EditorFiles } from '../src/contract/editor.ts'
import { editorPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

test('the file listing has tracked and untracked files, without ignored ones', async () => {
  svc = await bootService({ plugins: [editorPlugin()] })
  const repo = await initRepo()
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'a.ts'), '')
  writeFileSync(join(repo, '.gitignore'), 'dist/\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  mkdirSync(join(repo, 'dist'))
  writeFileSync(join(repo, 'dist', 'out.js'), '')
  writeFileSync(join(repo, 'new file.md'), '')
  writeFileSync(join(repo, 'café.txt'), '')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!

  const res = await svc.get(`/v1/worktrees/${worktree.id}/editor/files`)

  expect(res.status).toBe(200)
  expect([...(res.body as EditorFiles).files].sort()).toEqual(['.gitignore', 'README.md', 'café.txt', 'new file.md', 'src/a.ts'])
})

test('an unknown worktree has no file listing', async () => {
  svc = await bootService({ plugins: [editorPlugin()] })
  expect(await svc.get('/v1/worktrees/nope/editor/files')).toMatchObject({ status: 404 })
})
