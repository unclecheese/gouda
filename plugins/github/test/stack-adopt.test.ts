import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { ProjectStacks, StackCandidate } from '../src/contract.ts'
import { mergeStackFiles } from '../src/server/stack-file.ts'
import { buildBranches, fakeGhStack, git, type StackFile } from './stack-support.ts'
import { bootGitHub, widgetsProject } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

/**
 * One › two › three as pull requests #11 to #13 stacked by hand, each one's base the branch below, pushed to `hub`, a
 * remote three pushes to. Three is checked out in one worktree and two in another.
 */
async function chained(options: { listed?: boolean; realGhStack?: boolean; watchMs?: number } = {}) {
  const calls: string[][] = []
  env = await bootGitHub({ github: { stacksWatchMs: options.watchMs ?? 20, ...(options.realGhStack ? {} : { ghStack: fakeGhStack(calls) }) } })
  const { repo, project } = await widgetsProject(env.svc)
  buildBranches(repo)
  const hub = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-hub-')))
  execFileSync('git', ['init', '-q', '--bare', hub])
  git(repo, 'remote', 'add', 'hub', hub)
  git(repo, 'push', '-q', 'hub', 'one', 'two', 'three')
  git(repo, 'config', 'branch.three.pushRemote', 'hub')
  env.gh.state.pulls.set('acme/widgets', [
    { number: 11, title: 'One', state: 'open', head: 'one', base: 'main' },
    { number: 12, title: 'Two', state: 'open', head: 'two', base: 'one' },
    { number: 13, title: 'Three', state: 'open', head: 'three', base: 'two' },
    { number: 20, title: 'Elsewhere', state: 'open', head: 'elsewhere', base: 'main' },
  ])
  if (options.listed !== false) await env.svc.post('/v1/github/sync', {})
  const home = await createWorktree(env.svc, project, { kind: 'branch', branch: 'three' })
  const tucked = await createWorktree(env.svc, project, { kind: 'branch', branch: 'two' })
  return { svc: env.svc, repo, project, hub, home, tucked, calls }
}

/** Adds a commit to `branch` on the remote at `hub`, as someone else pushing to it. */
function pushElsewhere(hub: string, branch: string, file: string) {
  const clone = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-clone-')))
  execFileSync('git', ['clone', '-q', '--branch', branch, hub, clone])
  writeFileSync(join(clone, file), 'theirs\n')
  git(clone, 'add', '.')
  git(clone, '-c', 'user.name=Bo', '-c', 'user.email=bo@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `${file} from elsewhere`)
  git(clone, 'push', '-q', 'origin', branch)
}

const CHAIN: StackCandidate = {
  trunk: 'main',
  members: [{ branch: 'one', pr: 11, title: 'One' }, { branch: 'two', pr: 12, title: 'Two' }, { branch: 'three', pr: 13, title: 'Three' }],
}

test('the top of a chain of pull requests is offered it, and nothing lower down is', async () => {
  const { svc, home, tucked } = await chained()

  expect((await svc.get(`/v1/worktrees/${home.id}/stack/candidate`)).body).toEqual(CHAIN)
  expect((await svc.get(`/v1/worktrees/${tucked.id}/stack/candidate`)).body).toBeNull()
})

test('a chain Gouda hasn’t listed yet is found from GitHub', async () => {
  const { svc, home } = await chained({ listed: false })
  const asked = () => env!.gh.state.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/repos/acme/widgets/pulls?')).map((r) => new URL(r.path, 'http://x').searchParams.get('head'))

  expect((await svc.get(`/v1/worktrees/${home.id}/stack/candidate`)).body).toEqual(CHAIN)
  expect(asked()).toEqual(expect.arrayContaining(['acme:two', 'acme:one']))
})

test('adding the chain as a stack brings each branch up to its remote, runs gh stack init, and shows its pull requests', async () => {
  const { svc, repo, hub, home, tucked, calls, project } = await chained()
  git(repo, 'branch', '-D', 'one')
  pushElsewhere(hub, 'two', 'review.txt')

  const res = await svc.post(`/v1/worktrees/${home.id}/stack/adopt`, {})

  expect(res.body).toEqual({ message: 'Added 3 branches as a stack into main.', warning: null })
  expect(calls).toEqual([['init', '--base', 'main', 'one', 'two', 'three']])
  expect(git(repo, 'rev-parse', 'one')).toBe(git(hub, 'rev-parse', 'one'))
  expect(git(tucked.path, 'rev-parse', 'HEAD')).toBe(git(hub, 'rev-parse', 'two'))
  expect(git(tucked.path, 'symbolic-ref', '--short', 'HEAD')).toBe('two')
  const file = JSON.parse(readFileSync(join(repo, '.git', 'gh-stack'), 'utf8')) as StackFile
  expect(file.stacks.map((stack) => stack.branches.map((b) => b.branch))).toEqual([['one', 'two', 'three']])
  expect(existsSync(join(git(home.path, 'rev-parse', '--absolute-git-dir'), 'gh-stack'))).toBe(false)
  const stacks = await waitFor(async () => ((await svc.get('/v1/github/stacks')).body as ProjectStacks)[project.id])
  expect(stacks[0]!.members).toEqual([{ branch: 'one', pr: 11, merged: false }, { branch: 'two', pr: 12, merged: false }, { branch: 'three', pr: 13, merged: false }])
  expect((await svc.get(`/v1/worktrees/${home.id}/stack/candidate`)).body).toBeNull()
})

test('a branch with commits both here and on its remote is refused, and gh stack isn’t run', async () => {
  const { svc, repo, hub, home, calls } = await chained()
  pushElsewhere(hub, 'one', 'theirs.txt')
  git(repo, 'checkout', '-q', 'one')
  writeFileSync(join(repo, 'ours.txt'), 'ours\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'ours')
  git(repo, 'checkout', '-q', 'main')

  const res = await svc.post(`/v1/worktrees/${home.id}/stack/adopt`, {})

  expect(res).toMatchObject({ status: 409, body: { error: 'stack_diverged' } })
  expect(calls).toEqual([])
})

test('a worktree whose pull request builds on no other has nothing to add', async () => {
  const { svc, project } = await chained()
  const elsewhere = await createWorktree(svc, project, { name: 'elsewhere' })

  expect((await svc.get(`/v1/worktrees/${elsewhere.id}/stack/candidate`)).body).toBeNull()
  expect(await svc.post(`/v1/worktrees/${elsewhere.id}/stack/adopt`, {})).toMatchObject({ status: 409, body: { error: 'no_chain' } })
})

const ghStackInstalled = (() => {
  try {
    execFileSync('gh', ['stack', '--help'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

test.skipIf(!ghStackInstalled)('the real gh stack adds the chain from a linked worktree, with another holding a branch of it', async () => {
  const { svc, repo, home, tucked, project } = await chained({ realGhStack: true })

  const res = await svc.post(`/v1/worktrees/${home.id}/stack/adopt`, {})

  expect(res.body).toEqual({ message: 'Added 3 branches as a stack into main.', warning: null })
  const stacks = await waitFor(async () => ((await svc.get('/v1/github/stacks')).body as ProjectStacks)[project.id])
  expect(stacks.map((stack) => [stack.trunk, stack.members.map((member) => [member.branch, member.pr])])).toEqual([['main', [['one', 11], ['two', 12], ['three', 13]]]])
  expect(existsSync(join(git(home.path, 'rev-parse', '--absolute-git-dir'), 'gh-stack'))).toBe(false)
  expect(git(home.path, 'symbolic-ref', '--short', 'HEAD')).toBe('three')
  expect(git(tucked.path, 'symbolic-ref', '--short', 'HEAD')).toBe('two')
  expect(git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
}, 60_000)

const stackOf = (id: string, ...branches: string[]) => ({ id, trunk: { branch: 'main' }, branches: branches.map((branch) => ({ branch })) })
const ownFolder = (path: string) => git(path, 'rev-parse', '--absolute-git-dir')
const stacked = (repo: string) => (JSON.parse(readFileSync(join(repo, '.git', 'gh-stack'), 'utf8')) as StackFile).stacks.map((stack) => stack.branches.map((b) => b.branch))

test('a stack gh stack made in a worktree’s own git folder is gathered into the shared file, so Gouda shows it and offers nothing to add', async () => {
  const { svc, repo, project, home } = await chained()
  writeFileSync(join(repo, '.git', 'gh-stack'), JSON.stringify({ schemaVersion: 1, stacks: [stackOf('s1', 'elsewhere')] }))
  writeFileSync(join(ownFolder(home.path), 'gh-stack'), JSON.stringify({ schemaVersion: 1, repository: 'acme/widgets', stacks: [stackOf('s2', 'one', 'two', 'three')] }))

  const stacks = await waitFor(async () => {
    const shown = ((await svc.get('/v1/github/stacks')).body as ProjectStacks)[project.id]
    return shown?.length === 2 ? shown : null
  })

  expect(stacks.map((stack) => stack.members.map((member) => member.branch))).toEqual([['one', 'two', 'three'], ['elsewhere']])
  expect(existsSync(join(ownFolder(home.path), 'gh-stack'))).toBe(false)
  expect((await svc.get(`/v1/worktrees/${home.id}/stack/candidate`)).body).toBeNull()
})

test('a stack action gathers the worktree’s own stack file in first, rather than refusing', async () => {
  const { svc, repo, home, calls } = await chained({ watchMs: 60_000 })
  writeFileSync(join(repo, '.git', 'gh-stack'), JSON.stringify({ schemaVersion: 1, stacks: [stackOf('s1', 'elsewhere')] }))
  writeFileSync(join(ownFolder(home.path), 'gh-stack'), JSON.stringify({ schemaVersion: 1, stacks: [stackOf('s9', 'five')] }))

  const res = await svc.post(`/v1/worktrees/${home.id}/stack/adopt`, {})

  expect(res.body).toEqual({ message: 'Added 3 branches as a stack into main.', warning: null })
  expect(calls).toEqual([['init', '--base', 'main', 'one', 'two', 'three']])
  expect(stacked(repo)).toEqual([['five'], ['elsewhere'], ['one', 'two', 'three']])
  expect(existsSync(join(ownFolder(home.path), 'gh-stack'))).toBe(false)
})

test('merged stack files keep the newer one’s stacks, and the older one’s that share neither an id nor a branch with them', () => {
  const newer = JSON.stringify({ schemaVersion: 1, stacks: [stackOf('a', 'one', 'two'), stackOf('b', 'four')] })
  const older = JSON.stringify({ schemaVersion: 1, repository: 'acme/widgets', stacks: [stackOf('a', 'one'), stackOf('c', 'two', 'three'), stackOf('d', 'five')] })

  const merged = JSON.parse(mergeStackFiles(newer, older)) as StackFile & { repository: string }

  expect(merged.repository).toBe('acme/widgets')
  expect(merged.stacks.map((stack) => stack.branches.map((b) => b.branch))).toEqual([['one', 'two'], ['four'], ['five']])
})
