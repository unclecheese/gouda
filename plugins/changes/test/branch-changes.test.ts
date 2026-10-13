import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { BranchChanges } from '../src/contract/changes.ts'
import { changesPlugin } from '../src/server/plugin.ts'
import { commit } from './remote.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup() {
  svc = await bootService({ plugins: [changesPlugin()], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, worktree }
}

const branch = async (id: string) => {
  const res = await svc.get(`/v1/worktrees/${id}/changes/branch`)
  if (res.status !== 200) throw new Error(JSON.stringify(res.body))
  return res.body as BranchChanges
}

const diff = async (id: string, path: string, from?: string) => {
  const res = await svc.get(`/v1/worktrees/${id}/changes/branch/diff?${new URLSearchParams(from ? { path, from } : { path })}`)
  if (res.status !== 200) throw new Error(JSON.stringify(res.body))
  return (res.body as { diff: string }).diff
}

test('a branch’s changes are everything since it left the default branch: commits, uncommitted edits and untracked files', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'gone.txt')
  git(repo, 'checkout', '-qb', 'feature')
  await commit(repo, 'feature.txt', 'one\ntwo\n')
  await commit(repo, 'later.txt')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'main-only.txt')
  git(repo, 'checkout', '-q', 'feature')
  await writeFile(join(repo, 'README.md'), '# test\nedited\n')
  await rm(join(repo, 'gone.txt'))
  await writeFile(join(repo, 'scratch.txt'), 'a\nb\nc\n')

  const changes = await branch(worktree.id)
  expect(changes.base).toBe('main')
  expect(changes.mergeBase).toBe(git(repo, 'merge-base', 'HEAD', 'main'))
  expect(changes.files).toEqual([
    { path: 'feature.txt', status: 'added', additions: 2, deletions: 0, onDisk: true },
    { path: 'gone.txt', status: 'deleted', additions: 0, deletions: 1, onDisk: false },
    { path: 'later.txt', status: 'added', additions: 1, deletions: 0, onDisk: true },
    { path: 'README.md', status: 'modified', additions: 1, deletions: 0, onDisk: true },
    { path: 'scratch.txt', status: 'untracked', additions: 3, deletions: 0, onDisk: true },
  ])
  expect(await diff(worktree.id, 'README.md')).toContain('+edited')
  expect(await diff(worktree.id, 'feature.txt')).toContain('+two')
  expect(await diff(worktree.id, 'scratch.txt')).toContain('+c')
  expect(await diff(worktree.id, 'main-only.txt')).toBe('')
})

test('a rename across the branch diffs as one', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'old.txt', 'same\nlines\nhere\n')
  git(repo, 'checkout', '-qb', 'feature')
  git(repo, 'mv', 'old.txt', 'new.txt')
  git(repo, 'commit', '-qm', 'Rename')

  const changes = await branch(worktree.id)
  expect(changes.files).toEqual([{ path: 'new.txt', from: 'old.txt', status: 'renamed', additions: 0, deletions: 0, onDisk: true }])
  expect(await diff(worktree.id, 'new.txt', 'old.txt')).toMatch(/rename from old\.txt\nrename to new\.txt/)
})

test('without the default branch to compare against, a branch has no changes to show', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'branch', '-m', 'main', 'trunk')
  await writeFile(join(repo, 'README.md'), '# test\nedited\n')
  expect(await branch(worktree.id)).toEqual({ base: null, mergeBase: null, files: [] })
})
