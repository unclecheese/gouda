import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { worktreePath } from '@gouda/core/worktrees/list.ts'
import { addProject, createWorktree } from './helpers.ts'
import { git, initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

const TWO_HOURS = 2 * 60 * 60_000

/** Backdates git's index for the worktree at `path`, as if nothing had touched it for two hours. */
const untouched = (path: string) => {
  const index = git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
  const then = new Date(Date.now() - TWO_HOURS)
  utimesSync(index, then, then)
}

/** A worktree of its own branch with one commit on it, at `path` or in the repo's worktrees folder. */
const worktree = (repo: string, branch: string, path = worktreePath(repo, branch)) => {
  git(repo, 'worktree', 'add', '-q', '-b', branch, path)
  writeFileSync(join(path, `${branch}.txt`), `${branch}\n`)
  git(path, 'add', '.')
  git(path, 'commit', '-q', '-m', branch)
  return path
}

const merge = (repo: string, branch: string) => git(repo, 'merge', '--no-ff', '-q', '-m', `Merge ${branch}`, branch)

const sweep = async () => (await svc.post('/v1/worktrees/sweep')).body

test("Clean up removes merged worktrees Gouda doesn't hold once they're clean and untouched, keeping their branches", async () => {
  svc = await bootService()
  const repo = await initRepo()
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'ignore')
  const project = await addProject(svc, repo)

  const done = worktree(repo, 'done')
  mkdirSync(join(done, 'node_modules', 'left-pad'), { recursive: true })
  writeFileSync(join(done, 'node_modules', 'left-pad', 'index.js'), '')
  const fresh = worktree(repo, 'fresh')
  const open = worktree(repo, 'open')
  const edited = worktree(repo, 'edited')
  writeFileSync(join(edited, 'README.md'), '# edited\n')
  const added = worktree(repo, 'added')
  writeFileSync(join(added, 'notes.txt'), 'keep me\n')
  const locked = worktree(repo, 'locked')
  git(repo, 'worktree', 'lock', locked)
  const elsewhere = worktree(repo, 'elsewhere', join(dirname(repo), 'elsewhere'))
  const held = await createWorktree(svc, project, { kind: 'new', name: 'held' })
  for (const branch of ['done', 'fresh', 'edited', 'added', 'locked', 'elsewhere']) merge(repo, branch)
  for (const path of [done, open, edited, added, locked, elsewhere, held.path]) untouched(path)

  expect(await sweep()).toEqual([{ projectId: project.id, path: done, branch: 'done' }])
  expect(existsSync(done)).toBe(false)
  expect(git(repo, 'branch', '--list', 'done')).toContain('done')
  expect(git(repo, 'worktree', 'list')).not.toContain(done)
  for (const path of [fresh, open, edited, added, locked, elsewhere, held.path]) expect(existsSync(path)).toBe(true)
})

test("a branch merged into the base remote's default branch counts as merged", async () => {
  svc = await bootService()
  const repo = await initRepo({ origin: 'https://github.com/acme/widgets.git' })
  const project = await addProject(svc, repo)
  const shipped = worktree(repo, 'shipped')
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'shipped')
  untouched(shipped)

  expect(await sweep()).toEqual([{ projectId: project.id, path: shipped, branch: 'shipped' }])
  expect(existsSync(shipped)).toBe(false)
})
