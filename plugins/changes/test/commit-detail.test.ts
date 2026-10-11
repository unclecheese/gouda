import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { CommitDetail } from '../src/contract/changes.ts'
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

const detail = async (id: string, sha: string) => {
  const res = await svc.get(`/v1/worktrees/${id}/changes/commits/${sha}`)
  if (res.status !== 200) throw new Error(JSON.stringify(res.body))
  return res.body as CommitDetail
}

const diff = async (id: string, sha: string, path: string, from?: string) => {
  const query = new URLSearchParams(from ? { path, from } : { path })
  const res = await svc.get(`/v1/worktrees/${id}/changes/commits/${sha}/diff?${query}`)
  if (res.status !== 200) throw new Error(JSON.stringify(res.body))
  return (res.body as { diff: string }).diff
}

test("a commit's detail has its whole message, author, date and files with their line counts", async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'README.md'), '# test\nmore\n')
  await writeFile(join(repo, 'new.txt'), 'one\ntwo\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'Subject line\n\nThe body,\nover two lines.')
  const sha = git(repo, 'rev-parse', 'HEAD')

  const found = await detail(worktree.id, sha.slice(0, 7))
  expect(found).toMatchObject({
    sha,
    parents: [git(repo, 'rev-parse', 'HEAD~1')],
    author: 'Test',
    email: 'test@example.com',
    message: 'Subject line\n\nThe body,\nover two lines.',
  })
  expect(Math.abs(found.at - Date.now())).toBeLessThan(60_000)
  expect(found.files).toEqual([
    { path: 'README.md', status: 'modified', additions: 1, deletions: 0, onDisk: true },
    { path: 'new.txt', status: 'added', additions: 2, deletions: 0, onDisk: true },
  ])
  expect(await diff(worktree.id, sha, 'README.md')).toContain('@@ -1 +1,2 @@\n # test\n+more\n')
})

test('a rename is detected, and diffs as a rename when its old path comes along', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'old.txt', 'one\ntwo\nthree\nfour\nfive\n')
  git(repo, 'mv', 'old.txt', 'new.txt')
  await writeFile(join(repo, 'new.txt'), 'one\ntwo\nthree\nfour\nfive\nsix\n')
  git(repo, 'commit', '-qam', 'Rename')
  const sha = git(repo, 'rev-parse', 'HEAD')

  expect((await detail(worktree.id, sha)).files).toEqual([{ path: 'new.txt', from: 'old.txt', status: 'renamed', additions: 1, deletions: 0, onDisk: true }])
  const text = await diff(worktree.id, sha, 'new.txt', 'old.txt')
  expect(text).toContain('rename from old.txt\nrename to new.txt\n')
  expect(text).toContain('+six\n')
})

test('a merge lists and diffs what it brought in against its first parent', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'side.txt')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'main.txt')
  git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge side', 'side')
  const sha = git(repo, 'rev-parse', 'HEAD')

  const found = await detail(worktree.id, sha)
  expect(found.parents).toEqual([git(repo, 'rev-parse', 'HEAD^1'), git(repo, 'rev-parse', 'HEAD^2')])
  expect(found.files.map((file) => file.path)).toEqual(['side.txt'])
  const text = await diff(worktree.id, sha, 'side.txt')
  expect(text).toContain('@@ -0,0 +1 @@\n+side.txt\n')
  expect(text).not.toContain('@@@')
})

test('the root commit shows its files and their diff', async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'later.txt')
  const root = git(repo, 'rev-list', '--max-parents=0', 'HEAD')

  const found = await detail(worktree.id, root)
  expect(found).toMatchObject({ parents: [], message: 'init' })
  expect(found.files).toEqual([{ path: 'README.md', status: 'added', additions: 1, deletions: 0, onDisk: true }])
  expect(await diff(worktree.id, root, 'README.md')).toContain('new file mode 100644')
  expect(await diff(worktree.id, root, 'README.md')).toContain('+# test\n')
})

test("a file that's been deleted since, or that the commit deletes, isn't on disk", async () => {
  const { repo, worktree } = await setup()
  await commit(repo, 'gone.txt')
  const added = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'rm', '-q', 'gone.txt')
  git(repo, 'commit', '-qm', 'Remove gone.txt')
  const removed = git(repo, 'rev-parse', 'HEAD')

  expect((await detail(worktree.id, added)).files).toEqual([{ path: 'gone.txt', status: 'added', additions: 1, deletions: 0, onDisk: false }])
  expect((await detail(worktree.id, removed)).files).toEqual([{ path: 'gone.txt', status: 'deleted', additions: 0, deletions: 1, onDisk: false }])
  expect(await diff(worktree.id, removed, 'gone.txt')).toContain('deleted file mode')
})

test("a commit's diff is read with fixed flags, whatever the repo's diff config says", async () => {
  const { repo, worktree } = await setup()
  git(repo, 'config', 'diff.noprefix', 'true')
  git(repo, 'config', 'diff.context', '0')
  git(repo, 'config', 'color.ui', 'always')
  await writeFile(join(repo, 'README.md'), 'a\nb\nc\nd\n')
  git(repo, 'commit', '-qam', 'Rewrite')
  await writeFile(join(repo, 'README.md'), 'a\nb\nC\nd\n')
  git(repo, 'commit', '-qam', 'Edit')

  const text = await diff(worktree.id, git(repo, 'rev-parse', 'HEAD'), 'README.md')
  expect(text).toMatch(/^diff --git a\/README.md b\/README.md\n/)
  expect(text).toContain('--- a/README.md\n+++ b/README.md\n@@ -1,4 +1,4 @@\n a\n b\n-c\n+C\n d\n')
  expect(text).not.toContain('\x1b[')
})

test('a SHA that names no commit is refused by both routes', async () => {
  const { repo, worktree } = await setup()
  const base = `/v1/worktrees/${worktree.id}/changes/commits`
  expect((await svc.get(`${base}/main`)).body).toMatchObject({ error: 'bad_sha' })
  expect((await svc.get(`${base}/${encodeURIComponent('--all')}`)).status).toBe(400)
  expect((await svc.get(`${base}/0123456789abcdef`)).body).toMatchObject({ error: 'unknown_commit' })
  expect((await svc.get(`${base}/${git(repo, 'rev-parse', 'HEAD^{tree}')}`)).status).toBe(404)
  expect((await svc.get(`${base}/main/diff?path=README.md`)).body).toMatchObject({ error: 'bad_sha' })
  expect((await svc.get(`${base}/0123456789abcdef/diff?path=README.md`)).status).toBe(404)
  const sha = git(repo, 'rev-parse', 'HEAD')
  expect((await svc.get(`${base}/${sha}/diff?path=../etc/passwd`)).body).toMatchObject({ error: 'bad_path' })
  expect((await svc.get(`${base}/${sha}/diff`)).status).toBe(400)
})
