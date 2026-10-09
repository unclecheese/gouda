import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { bootWithAgents, newSession, prompt, waitForState } from '@gouda/plugin-agents/test/support.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { Changes } from '../src/contract/changes.ts'
import { changesPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }

async function setup() {
  svc = await bootService({ plugins: [changesPlugin()], env })
  const repo = await initRepo()
  await writeFile(join(repo, 'a.txt'), 'one\n')
  await writeFile(join(repo, 'b.txt'), 'bee\n')
  await writeFile(join(repo, '.gitignore'), '*.log\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'files')
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, project, worktree }
}

const changes = async (id: string) => ((await svc.get(`/v1/worktrees/${id}/changes`)).body as Changes).files
const discard = (id: string, body: unknown) => svc.post(`/v1/worktrees/${id}/changes/discard`, body)
const discardAll = (id: string, body?: unknown) => svc.post(`/v1/worktrees/${id}/changes/discard-all`, body)
const commit = (id: string, body: unknown) => svc.post(`/v1/worktrees/${id}/changes/commit`, body)
const read = (repo: string, file: string) => readFileSync(join(repo, file), 'utf8')

test('discarding a modified file restores it from the last commit', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'changed\n')
  await writeFile(join(repo, 'b.txt'), 'kept\n')

  const res = await discard(worktree.id, { paths: ['a.txt'] })

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ modified: 1 })
  expect(read(repo, 'a.txt')).toBe('one\n')
  expect(read(repo, 'b.txt')).toBe('kept\n')
})

test('discarding a staged file clears both the index and the working tree', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'staged\n')
  git(repo, 'add', 'a.txt')
  await writeFile(join(repo, 'a.txt'), 'staged and more\n')
  await writeFile(join(repo, 'added.txt'), 'new\n')
  git(repo, 'add', 'added.txt')

  expect((await discard(worktree.id, { paths: ['a.txt', 'added.txt'] })).status).toBe(200)

  expect(read(repo, 'a.txt')).toBe('one\n')
  expect(existsSync(join(repo, 'added.txt'))).toBe(false)
  expect(await changes(worktree.id)).toEqual([])
})

test('discarding a deleted file brings it back', async () => {
  const { repo, worktree } = await setup()
  await rm(join(repo, 'b.txt'))
  expect((await discard(worktree.id, { paths: ['b.txt'] })).status).toBe(200)
  expect(read(repo, 'b.txt')).toBe('bee\n')
})

test('discarding a rename restores both names', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'mv', 'a.txt', 'moved.txt')
  expect(await changes(worktree.id)).toEqual([expect.objectContaining({ path: 'moved.txt', from: 'a.txt', staged: 'renamed' })])

  expect((await discard(worktree.id, { paths: ['moved.txt'], from: 'a.txt' })).status).toBe(200)

  expect(read(repo, 'a.txt')).toBe('one\n')
  expect(existsSync(join(repo, 'moved.txt'))).toBe(false)
  expect(await changes(worktree.id)).toEqual([])
})

test('discarding an untracked file deletes it', async () => {
  const { repo, worktree } = await setup()
  await mkdir(join(repo, 'new'))
  await writeFile(join(repo, 'new', 'one.txt'), 'x\n')
  await writeFile(join(repo, 'new', 'two.txt'), 'y\n')

  expect((await discard(worktree.id, { paths: ['new/one.txt'] })).status).toBe(200)

  expect(existsSync(join(repo, 'new', 'one.txt'))).toBe(false)
  expect(read(repo, 'new/two.txt')).toBe('y\n')
})

test('paths with brackets and stars are discarded, staged and unstaged literally', async () => {
  const { repo, worktree } = await setup()
  await mkdir(join(repo, 'app', '[slug]'), { recursive: true })
  await mkdir(join(repo, 'app', 's'), { recursive: true })
  await writeFile(join(repo, 'app', '[slug]', 'page.tsx'), 'one\n')
  await writeFile(join(repo, 'app', 's', 'page.tsx'), 'one\n')
  await writeFile(join(repo, '*.txt'), 'star\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'pages')
  await writeFile(join(repo, 'app', '[slug]', 'page.tsx'), 'two\n')
  await writeFile(join(repo, 'app', 's', 'page.tsx'), 'two\n')
  await writeFile(join(repo, '*.txt'), 'starred\n')
  await writeFile(join(repo, 'a.txt'), 'changed\n')

  await svc.post(`/v1/worktrees/${worktree.id}/changes/stage`, { paths: ['app/[slug]/page.tsx', '*.txt'] })
  expect(git(repo, 'diff', '--cached', '--name-only')).toBe('*.txt\napp/[slug]/page.tsx')

  await svc.post(`/v1/worktrees/${worktree.id}/changes/unstage`, { paths: ['*.txt'] })
  expect(git(repo, 'diff', '--cached', '--name-only')).toBe('app/[slug]/page.tsx')

  expect((await discard(worktree.id, { paths: ['app/[slug]/page.tsx', '*.txt'] })).status).toBe(200)
  expect(read(repo, 'app/[slug]/page.tsx')).toBe('one\n')
  expect(read(repo, '*.txt')).toBe('star\n')
  expect(read(repo, 'app/s/page.tsx')).toBe('two\n')
  expect(read(repo, 'a.txt')).toBe('changed\n')
})

test('discard needs at least one path inside the worktree', async () => {
  const { worktree } = await setup()
  expect((await discard(worktree.id, { paths: [] })).status).toBe(400)
  expect((await discard(worktree.id, { paths: ['../outside.txt'] })).status).toBe(400)
  expect((await discard(worktree.id, { paths: ['a.txt'], from: '/etc/passwd' })).status).toBe(400)
})

test('discard all resets tracked files and removes untracked ones, leaving ignored files', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'changed\n')
  git(repo, 'add', 'a.txt')
  await rm(join(repo, 'b.txt'))
  await mkdir(join(repo, 'fresh'))
  await writeFile(join(repo, 'fresh', 'new.txt'), 'x\n')
  await writeFile(join(repo, 'debug.log'), 'keep me\n')

  const res = await discardAll(worktree.id)

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ dirty: false })
  expect(read(repo, 'a.txt')).toBe('one\n')
  expect(read(repo, 'b.txt')).toBe('bee\n')
  expect(existsSync(join(repo, 'fresh'))).toBe(false)
  expect(read(repo, 'debug.log')).toBe('keep me\n')
})

test('an archived worktree refuses to discard', async () => {
  const { project } = await setup()
  const worktree = await createWorktree(svc, project, { name: 'old', base: 'main' })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(200)
  for (const res of [await discard(worktree.id, { paths: ['a.txt'] }), await discardAll(worktree.id)]) {
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: 'worktree_unavailable' })
  }
})

test('discarding while Claude is mid-turn asks first, and goes ahead when forced', async () => {
  const booted = await bootWithAgents({ plugins: (agents) => [changesPlugin({ busy: [agents.busy] })] })
  svc = booted.svc
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await writeFile(join(repo, 'README.md'), 'mine\n')
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')

  for (const res of [await discard(worktree.id, { paths: ['README.md'] }), await discardAll(worktree.id)]) {
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'worktree_busy', message: 'Claude is working in this worktree.' })
  }
  expect(read(repo, 'README.md')).toBe('mine\n')

  expect((await discard(worktree.id, { paths: ['README.md'], force: true })).status).toBe(200)
  expect(read(repo, 'README.md')).not.toBe('mine\n')
  await writeFile(join(repo, 'README.md'), 'again\n')
  expect((await discardAll(worktree.id, { force: true })).status).toBe(200)
  expect(read(repo, 'README.md')).not.toBe('again\n')
})

test('the head commit’s message comes back for amending', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'Subject line\n\nA body that explains.')
  const res = await svc.get(`/v1/worktrees/${worktree.id}/changes/head`)
  expect(res.status).toBe(200)
  expect(res.body).toEqual({ sha: git(repo, 'rev-parse', 'HEAD'), message: 'Subject line\n\nA body that explains.' })
})

test('amending folds the staged files into the last commit', async () => {
  const { repo, worktree } = await setup()
  const parent = git(repo, 'rev-parse', 'HEAD~1')
  await writeFile(join(repo, 'a.txt'), 'amended\n')
  git(repo, 'add', 'a.txt')

  const res = await commit(worktree.id, { message: 'Files, amended', amend: true })

  expect(res.status).toBe(200)
  expect(git(repo, 'rev-parse', 'HEAD~1')).toBe(parent)
  expect(git(repo, 'log', '-1', '--format=%s')).toBe('Files, amended')
  expect(git(repo, 'show', 'HEAD:a.txt')).toBe('amended')
})

test('amending with nothing staged rewords the last commit', async () => {
  const { repo, worktree } = await setup()
  const parent = git(repo, 'rev-parse', 'HEAD~1')
  await writeFile(join(repo, 'b.txt'), 'not staged\n')

  const res = await commit(worktree.id, { message: 'Better words', amend: true })

  expect(res.status).toBe(200)
  expect(git(repo, 'rev-parse', 'HEAD~1')).toBe(parent)
  expect(git(repo, 'log', '-1', '--format=%s')).toBe('Better words')
  expect(git(repo, 'show', 'HEAD:b.txt')).toBe('bee')
  expect(read(repo, 'b.txt')).toBe('not staged\n')
})

test('a commit hook’s refusal comes back with what the hook printed', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "lint failed: a.txt" >&2\nexit 1\n', { mode: 0o755 })
  await writeFile(join(repo, 'a.txt'), 'x\n')

  const res = await commit(worktree.id, { message: 'Blocked', all: true })

  expect(res.status).toBe(409)
  expect(res.body).toEqual({ error: 'commit_failed', message: 'lint failed: a.txt' })
})
