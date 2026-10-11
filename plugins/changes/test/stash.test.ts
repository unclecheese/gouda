import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { CommitDetail, Stash } from '../src/contract/changes.ts'
import { changesPlugin, type ChangesPluginOptions } from '../src/server/plugin.ts'
import { commit } from './remote.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup(options: ChangesPluginOptions = {}) {
  svc = await bootService({ plugins: [changesPlugin(options)], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, project, worktree }
}

const route = (id: string, path: string) => `/v1/worktrees/${id}/changes/${path}`
const stash = (id: string, body?: unknown) => svc.post(route(id, 'stash'), body)
const act = (id: string, sha: string, action: 'apply' | 'pop' | 'drop', body?: unknown) => svc.post(route(id, `stashes/${sha}/${action}`), body)
const stashes = async (id: string) => (await svc.get(route(id, 'stashes'))).body as Stash[]
const porcelain = (path: string) => git(path, 'status', '--porcelain')

test('stash saves tracked changes and untracked files with the message, leaving the tree clean', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'README.md'), '# changed\n')
  await writeFile(join(repo, 'new.txt'), 'new\n')

  const res = await stash(worktree.id, { message: 'half done' })

  expect(res.status).toBe(200)
  expect(res.body.status).toMatchObject({ dirty: false, modified: 0, untracked: 0 })
  expect(porcelain(repo)).toBe('')
  const [saved] = await stashes(worktree.id)
  expect(saved).toMatchObject({ sha: git(repo, 'rev-parse', 'refs/stash'), index: 0, branch: 'main', message: 'half done' })
  expect(Math.abs(saved!.at - Date.now())).toBeLessThan(60_000)
  expect(git(repo, 'show', '--format=', '--name-only', 'refs/stash^3')).toBe('new.txt')
})

test('a stash without a message keeps the one git gives it, and ignored files stay behind', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, '.gitignore'), 'build/\n')
  git(repo, 'add', '.gitignore')
  git(repo, 'commit', '-qm', 'Ignore build')
  await writeFile(join(repo, 'README.md'), '# changed\n')
  git(repo, 'checkout', '-q', '-b', 'side')
  await mkdir(join(repo, 'build'))
  await writeFile(join(repo, 'build', 'out.js'), 'built\n')

  expect((await stash(worktree.id)).status).toBe(200)

  expect(await stashes(worktree.id)).toEqual([expect.objectContaining({ branch: 'side', message: expect.stringMatching(/^[0-9a-f]{7,} Ignore build$/) })])
  expect(await readFile(join(repo, 'build', 'out.js'), 'utf8')).toBe('built\n')
})

test('nothing to stash says so, and leaves the list alone', async () => {
  const { worktree } = await setup()
  const res = await stash(worktree.id, { message: 'nothing' })
  expect(res.status).toBe(400)
  expect(res.body).toEqual({ error: 'nothing_to_stash', message: 'Nothing to stash.' })
  expect(await stashes(worktree.id)).toEqual([])
})

test('every worktree of the repo sees one list, newest first', async () => {
  const { repo, project, worktree } = await setup()
  const other = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await writeFile(join(repo, 'README.md'), '# main\n')
  await stash(worktree.id, { message: 'from main' })
  await writeFile(join(other.path, 'README.md'), '# feature\n')
  await stash(other.id, { message: 'from feature' })

  const expected = [
    expect.objectContaining({ index: 0, branch: 'feature', message: 'from feature' }),
    expect.objectContaining({ index: 1, branch: 'main', message: 'from main' }),
  ]
  expect(await stashes(worktree.id)).toEqual(expected)
  expect(await stashes(other.id)).toEqual(expected)
})

test('apply, pop and drop act on the stash named by its SHA after another worktree shifts the indices', async () => {
  const { repo, project, worktree } = await setup()
  const other = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  await writeFile(join(repo, 'a.txt'), 'a\n')
  await stash(worktree.id, { message: 'a' })
  const a = (await stashes(worktree.id))[0]!.sha
  await writeFile(join(repo, 'b.txt'), 'b\n')
  await stash(worktree.id, { message: 'b' })
  const b = (await stashes(worktree.id))[0]!.sha
  await writeFile(join(other.path, 'c.txt'), 'c\n')
  await stash(other.id, { message: 'c' })

  const applied = await act(worktree.id, a, 'apply')
  expect(applied.status).toBe(200)
  expect(applied.body).toMatchObject({ conflicted: false, status: { untracked: 1 } })
  expect(porcelain(repo)).toBe('?? a.txt')
  expect((await stashes(worktree.id)).map((s) => s.message)).toEqual(['c', 'b', 'a'])
  git(repo, 'clean', '-qf')

  expect((await act(worktree.id, b, 'pop')).status).toBe(200)
  expect(porcelain(repo)).toBe('?? b.txt')
  expect((await stashes(worktree.id)).map((s) => s.message)).toEqual(['c', 'a'])

  expect((await act(worktree.id, a, 'drop')).status).toBe(204)
  expect((await stashes(worktree.id)).map((s) => s.message)).toEqual(['c'])
  git(repo, 'clean', '-qf')

  const gone = await act(worktree.id, a, 'pop')
  expect(gone.status).toBe(409)
  expect(gone.body).toMatchObject({ error: 'stash_gone' })
  expect((await act(worktree.id, b, 'drop')).body).toMatchObject({ error: 'stash_gone' })
})

/**
 * A git on PATH that, once `shift` names a worktree, stashes a file there straight after the next `git stash list`,
 * so the indices move between finding a stash and acting on it, as a terminal's `git stash` would.
 */
async function shiftingGit() {
  const dir = await mkdtemp(join(tmpdir(), 'gouda-git-'))
  const flag = join(dir, 'shift')
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  await writeFile(
    join(dir, 'git'),
    `#!/bin/sh\n"${real}" "$@"; code=$?\nif [ "$1 $2" = "stash list" ] && [ -f "${flag}" ]; then at=$(cat "${flag}"); rm "${flag}"; echo $$ > "$at/shifted.txt"; "${real}" -C "$at" stash push -q -u -m shifted; fi\nexit $code\n`,
  )
  await chmod(join(dir, 'git'), 0o755)
  return { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', PATH: `${dir}:${process.env.PATH}` }, shift: (path: string) => writeFile(flag, path) }
}

test('drop and pop still act on the stash named by its SHA when a terminal stashes in another worktree mid-way', async () => {
  const shifting = await shiftingGit()
  svc = await bootService({ plugins: [changesPlugin()], env: shifting.env })
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const other = await createWorktree(svc, project, { name: 'feature', base: 'main' })
  for (const name of ['a', 'b']) {
    await writeFile(join(repo, `${name}.txt`), `${name}\n`)
    await stash(worktree.id, { message: name })
  }
  const [b, a] = (await stashes(worktree.id)).map((s) => s.sha)

  await shifting.shift(other.path)
  expect((await act(worktree.id, b!, 'drop')).status).toBe(204)
  expect((await stashes(worktree.id)).map((s) => s.message)).toEqual(['shifted', 'a'])

  await shifting.shift(other.path)
  expect((await act(worktree.id, a!, 'pop')).status).toBe(200)
  expect(porcelain(repo)).toBe('?? a.txt')
  expect((await stashes(worktree.id)).map((s) => s.message)).toEqual(['shifted', 'shifted'])
})

test('apply and pop refuse while the tree has changes, so a stash is never applied over them', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'README.md'), '# stashed\n')
  await stash(worktree.id)
  const sha = (await stashes(worktree.id))[0]!.sha
  await writeFile(join(repo, 'mine.txt'), 'mine\n')

  for (const action of ['apply', 'pop'] as const) {
    const res = await act(worktree.id, sha, action)
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: 'stash_dirty' })
  }
  expect(porcelain(repo)).toBe('?? mine.txt')
  expect(await stashes(worktree.id)).toHaveLength(1)
})

test('a pop that conflicts keeps the stash and says so', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'README.md'), '# stashed\n')
  await stash(worktree.id)
  const sha = (await stashes(worktree.id))[0]!.sha
  await writeFile(join(repo, 'README.md'), '# committed\n')
  git(repo, 'commit', '-qam', 'Clash')

  const res = await act(worktree.id, sha, 'pop')

  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ conflicted: true, status: { conflicted: 1, operation: null } })
  expect(porcelain(repo)).toBe('UU README.md')
  expect((await stashes(worktree.id)).map((s) => s.sha)).toEqual([sha])
})

test('a stash that conflicts carries the base in its markers', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'README.md'), '# stashed\n')
  await stash(worktree.id)
  const sha = (await stashes(worktree.id))[0]!.sha
  await writeFile(join(repo, 'README.md'), '# committed\n')
  git(repo, 'commit', '-qam', 'Clash')

  expect((await act(worktree.id, sha, 'apply')).body).toMatchObject({ conflicted: true })
  expect(await readFile(join(repo, 'README.md'), 'utf8')).toMatch(/^\|{7} .*\n# test\n=======$/m)
})

test('stash and switch refuse while a pop left files conflicted, asking for them resolved', async () => {
  const { repo, worktree } = await setup()
  git(repo, 'branch', 'side')
  await writeFile(join(repo, 'README.md'), '# stashed\n')
  await stash(worktree.id)
  const sha = (await stashes(worktree.id))[0]!.sha
  await writeFile(join(repo, 'README.md'), '# committed\n')
  git(repo, 'commit', '-qam', 'Clash')
  await act(worktree.id, sha, 'pop')

  const unresolved = { error: 'conflicts_unresolved', message: 'Resolve the conflicted files first.' }
  expect((await stash(worktree.id)).body).toEqual(unresolved)
  expect((await svc.post(route(worktree.id, 'switch'), { branch: 'side' })).body).toEqual(unresolved)
  expect((await svc.post(route(worktree.id, 'switch'), { branch: 'side', stash: true })).body).toEqual(unresolved)
  expect(porcelain(repo)).toBe('UU README.md')
})

test('every stash write tells the project’s Stashes tabs', async () => {
  const { repo, project, worktree } = await setup()
  const events = await svc.events()
  const told = () => events.next((m) => m.channel === 'changes:stashes' && (m.payload as { projectId: string }).projectId === project.id)

  await writeFile(join(repo, 'a.txt'), 'a\n')
  await stash(worktree.id)
  await told()
  const sha = (await stashes(worktree.id))[0]!.sha
  await act(worktree.id, sha, 'apply')
  await told()
  await act(worktree.id, sha, 'drop')
  await told()
  events.close()
})

test('stash, apply and pop ask first while something is working in the worktree, and go ahead when forced', async () => {
  const { repo, worktree } = await setup({ busy: [() => 'Claude is working in this worktree.'] })
  await writeFile(join(repo, 'a.txt'), 'a\n')

  expect((await stash(worktree.id)).body).toEqual({ error: 'worktree_busy', message: 'Claude is working in this worktree.' })
  expect((await stash(worktree.id, { force: true })).status).toBe(200)
  const sha = (await stashes(worktree.id))[0]!.sha
  for (const action of ['apply', 'pop'] as const) expect((await act(worktree.id, sha, action)).body).toMatchObject({ error: 'worktree_busy' })
  expect((await act(worktree.id, sha, 'pop', { force: true })).status).toBe(200)
  expect(porcelain(repo)).toBe('?? a.txt')
})

test('stash, apply and pop wait for a merge in progress', async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'a.txt'), 'a\n')
  await stash(worktree.id)
  const sha = (await stashes(worktree.id))[0]!.sha
  git(repo, 'checkout', '-q', '-b', 'side')
  await commit(repo, 'README.md', '# side\n')
  git(repo, 'checkout', '-q', 'main')
  await commit(repo, 'README.md', '# main\n')
  expect(() => git(repo, 'merge', '-q', 'side')).toThrow()

  for (const res of [await stash(worktree.id), await act(worktree.id, sha, 'apply'), await act(worktree.id, sha, 'pop')]) {
    expect(res.body).toEqual({ error: 'operation_in_progress', message: 'A merge is in progress. Continue or abort it first.' })
  }
  expect(await stashes(worktree.id)).toHaveLength(1)
})

test("a stash's detail lists its tracked changes and the untracked files it saved, each with its diff", async () => {
  const { repo, worktree } = await setup()
  await writeFile(join(repo, 'README.md'), '# test\nmore\n')
  await writeFile(join(repo, 'new.txt'), 'one\ntwo\n')
  await stash(worktree.id, { message: 'both' })
  const sha = (await stashes(worktree.id))[0]!.sha

  const res = await svc.get(route(worktree.id, `stashes/${sha}`))
  expect(res.status).toBe(200)
  const detail = res.body as CommitDetail
  expect(detail).toMatchObject({ sha, message: 'On main: both', parents: [git(repo, 'rev-parse', 'HEAD'), expect.any(String), expect.any(String)] })
  expect(detail.files).toEqual([
    { path: 'README.md', status: 'modified', additions: 1, deletions: 0, onDisk: true },
    { path: 'new.txt', status: 'untracked', additions: 2, deletions: 0, onDisk: false },
  ])

  const diff = async (path: string) => ((await svc.get(route(worktree.id, `stashes/${sha}/diff?path=${path}`))).body as { diff: string }).diff
  expect(await diff('README.md')).toContain('@@ -1 +1,2 @@\n # test\n+more\n')
  expect(await diff('new.txt')).toContain('new file mode 100644')
  expect(await diff('new.txt')).toContain('+one\n+two\n')
  expect((await svc.get(route(worktree.id, `stashes/${'f'.repeat(40)}`))).body).toMatchObject({ error: 'stash_gone' })
})
