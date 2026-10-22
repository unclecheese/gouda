import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { GitHubPluginOptions } from '../src/server/plugin.ts'
import type { GhStack } from '../src/server/stack-ops.ts'
import type { ProjectStacks, StackSynced } from '../src/contract.ts'
import { bootGitHub, widgetsProject } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const tryGit = (cwd: string, ...args: string[]) => {
  try {
    git(cwd, ...args)
    return true
  } catch {
    return false
  }
}

type StackFile = { stacks: Array<{ branches: Array<{ branch: string; pullRequest?: { number: number; merged?: boolean } }> }> }

/**
 * Stands in for `gh stack`. Like the real one, it reads its file from the worktree's own git folder, and its rebase
 * checks each branch out in turn, so it fails on one another worktree has. It restacks each branch onto the one below
 * with plain git. Sync marks the lowest pull request merged, and push is only noted.
 */
function fakeGhStack(calls: string[][], answers: Partial<Record<string, { code: number; output: string }>> = {}): GhStack {
  let before = new Map<string, string>()
  let home = ''
  return async (cwd, args) => {
    calls.push(args)
    const answer = answers[args[0]!]
    if (answer) return answer
    const path = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'gh-stack')
    if (!existsSync(path)) return { code: 1, output: `✗ current branch "${git(cwd, 'symbolic-ref', '--short', 'HEAD')}" is not part of a stack` }
    const file = JSON.parse(readFileSync(path, 'utf8')) as StackFile
    if (args[0] === 'sync') {
      file.stacks[0]!.branches[0]!.pullRequest!.merged = true
      writeFileSync(path, JSON.stringify(file))
    }
    const branches = file.stacks[0]!.branches.map((b) => b.branch)
    if (args[0] === 'rebase' && args[1] === '--abort') {
      tryGit(cwd, 'rebase', '--abort')
      for (const [branch, sha] of before) git(cwd, 'update-ref', `refs/heads/${branch}`, sha)
      git(cwd, 'checkout', '-q', home)
      return { code: 0, output: '✓ Rebase aborted and branches restored' }
    }
    if (args[0] !== 'rebase') return { code: 0, output: '' }
    before = new Map(branches.map((branch) => [branch, git(cwd, 'rev-parse', branch)]))
    home = git(cwd, 'symbolic-ref', '--short', 'HEAD')
    for (let i = 1; i < branches.length; i++) {
      try {
        execFileSync('git', ['rebase', '-q', branches[i - 1]!, branches[i]!], { cwd, stdio: 'pipe' })
      } catch (error) {
        return { code: (error as { stderr?: Buffer }).stderr?.toString().includes('already used by worktree') ? 1 : 3, output: `✗ ${String((error as { stderr?: Buffer }).stderr)}` }
      }
    }
    git(cwd, 'checkout', '-q', home)
    return { code: 0, output: '✓ Rebased' }
  }
}

/** A project with a stack of one › two › three, each adding a file, three checked out in one worktree and two in another. */
async function stacked(options: GitHubPluginOptions = {}, answers?: Parameters<typeof fakeGhStack>[1]) {
  const calls: string[][] = []
  const runner = fakeGhStack(calls, answers)
  env = await bootGitHub({ github: { stacksWatchMs: 20, ghStack: runner, ...options } })
  const made = await widgetsProject(env.svc)
  const repo = made.repo
  let base = 'main'
  for (const branch of ['one', 'two', 'three']) {
    git(repo, 'checkout', '-q', '-b', branch, base)
    writeFileSync(join(repo, `${branch}.txt`), `${branch}\n`)
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', branch)
    base = branch
  }
  git(repo, 'checkout', '-q', 'main')
  writeFileSync(join(repo, '.git', 'gh-stack'), JSON.stringify({
    schemaVersion: 1,
    stacks: [{ trunk: { branch: 'main' }, branches: ['one', 'two', 'three'].map((branch, i) => ({ branch, pullRequest: { number: i + 1 } })) }],
  }))
  await waitFor(async () => ((await env!.svc.get('/v1/github/stacks')).body as ProjectStacks)[made.project.id])
  const home = await createWorktree(env.svc, made.project, { kind: 'branch', branch: 'three' })
  const tucked = await createWorktree(env.svc, made.project, { kind: 'branch', branch: 'two' })
  return { ...made, home, tucked, calls }
}

const status = (cwd: string) => execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trimEnd()
const subjects = (repo: string, branch: string) => git(repo, 'log', '--format=%s', `main..${branch}`).split('\n')

test('committing to a lower branch puts the change there, restacks the branches above, and leaves the rest as it was', async () => {
  const { repo, home, tucked } = await stacked()
  writeFileSync(join(home.path, 'README.md'), '# fixed\n')
  git(home.path, 'add', 'README.md')
  writeFileSync(join(home.path, 'three.txt'), 'three, edited\n')
  writeFileSync(join(home.path, 'notes.txt'), 'scratch\n')

  const res = await env!.svc.post(`/v1/worktrees/${home.id}/stack/commit`, { member: 'one', message: 'Fix the readme', all: false })

  expect(res.status).toBe(200)
  expect(res.body).toEqual({ message: 'Committed to one, and restacked the branches above it.', warning: null })
  expect(subjects(repo, 'one')).toEqual(['Fix the readme', 'one'])
  expect(subjects(repo, 'three')).toEqual(['three', 'two', 'Fix the readme', 'one'])
  expect(git(home.path, 'symbolic-ref', '--short', 'HEAD')).toBe('three')
  expect(status(home.path)).toBe(' M three.txt\n?? notes.txt')
  expect(git(tucked.path, 'symbolic-ref', '--short', 'HEAD')).toBe('two')
  expect(git(tucked.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'two'))
  expect(status(tucked.path)).toBe('')
  expect(git(repo, 'stash', 'list')).toBe('')
})

test('with nothing staged, everything changed goes to the lower branch', async () => {
  const { repo, home } = await stacked()
  writeFileSync(join(home.path, 'one.txt'), 'one, fixed\n')
  writeFileSync(join(home.path, 'added.txt'), 'new\n')

  expect((await env!.svc.post(`/v1/worktrees/${home.id}/stack/commit`, { member: 'two', message: 'Both', all: true })).status).toBe(200)

  expect(git(repo, 'show', '--format=', '--name-only', 'two')).toBe('added.txt\none.txt')
  expect(status(home.path)).toBe('')
})

test('a change that builds on a higher branch is refused, and nothing moves', async () => {
  const { repo, home } = await stacked()
  const heads = git(repo, 'rev-parse', 'one', 'two', 'three')
  writeFileSync(join(home.path, 'three.txt'), 'three, edited\n')
  git(home.path, 'add', 'three.txt')

  const res = await env!.svc.post(`/v1/worktrees/${home.id}/stack/commit`, { member: 'one', message: 'Nope', all: false })

  expect(res.status).toBe(409)
  expect(res.body).toMatchObject({ error: 'stack_patch', message: 'These changes don’t apply to one as it is: they build on a branch above it.' })
  expect(git(repo, 'rev-parse', 'one', 'two', 'three')).toBe(heads)
  expect(status(home.path)).toBe('M  three.txt')
})

test('a worktree holding a stack branch with changes of its own is named, and nothing moves', async () => {
  const { repo, home, tucked } = await stacked()
  const heads = git(repo, 'rev-parse', 'one', 'two', 'three')
  writeFileSync(join(tucked.path, 'two.txt'), 'two, edited\n')
  writeFileSync(join(home.path, 'README.md'), '# fixed\n')

  const res = await env!.svc.post(`/v1/worktrees/${home.id}/stack/commit`, { member: 'one', message: 'Fix', all: true })

  expect(res.status).toBe(409)
  expect(res.body).toMatchObject({ error: 'stack_dirty' })
  expect((res.body as { message: string }).message).toContain(`${tucked.name} has changes on two`)
  expect(git(repo, 'rev-parse', 'one', 'two', 'three')).toBe(heads)
  expect(status(home.path)).toBe(' M README.md')
})

test('when the restack fails, every branch goes back, and the changes come back staged as they were', async () => {
  const { repo, home, tucked } = await stacked({}, { rebase: { code: 3, output: '⚠ Rebasing two onto one — conflict' } })
  const heads = git(repo, 'rev-parse', 'one', 'two', 'three')
  writeFileSync(join(home.path, 'README.md'), '# fixed\n')
  git(home.path, 'add', 'README.md')
  writeFileSync(join(home.path, 'notes.txt'), 'scratch\n')

  const res = await env!.svc.post(`/v1/worktrees/${home.id}/stack/commit`, { member: 'one', message: 'Fix', all: false })

  expect(res.status).toBe(409)
  expect(res.body).toMatchObject({ error: 'stack_failed', message: 'It conflicts with a branch above one, so nothing was committed.' })
  expect(git(repo, 'rev-parse', 'one', 'two', 'three')).toBe(heads)
  expect(status(home.path)).toBe('M  README.md\n?? notes.txt')
  expect(git(tucked.path, 'symbolic-ref', '--short', 'HEAD')).toBe('two')
  expect(git(repo, 'stash', 'list')).toBe('')
})

test('only a branch below the worktree’s own on its stack can be committed to', async () => {
  const { home, tucked } = await stacked()
  writeFileSync(join(tucked.path, 'README.md'), '# fixed\n')
  for (const member of ['two', 'three', 'elsewhere']) {
    const res = await env!.svc.post(`/v1/worktrees/${tucked.id}/stack/commit`, { member, message: 'Fix', all: true })
    expect(res.status, member).toBe(400)
    expect(res.body).toMatchObject({ error: 'bad_member' })
  }
  expect((await env!.svc.post(`/v1/worktrees/${home.id}/stack/commit`, { member: 'one', message: ' ', all: true })).body).toMatchObject({ error: 'message_required' })
})

test('pushing and syncing run gh stack against the branch’s push remote, and say why they failed', async () => {
  const { home, calls } = await stacked({}, { sync: { code: 1, output: '✓ Fetched latest main\n✗ could not push three: rejected' } })
  git(home.path, 'remote', 'add', 'fork', 'git@github.com:me/widgets.git')
  git(home.path, 'config', 'branch.three.pushRemote', 'fork')

  expect((await env!.svc.post(`/v1/worktrees/${home.id}/stack/push`, {})).body).toEqual({ message: 'Pushed the stack.', warning: null })
  const synced = await env!.svc.post(`/v1/worktrees/${home.id}/stack/sync`, {})

  expect(calls).toEqual([['push', '--remote', 'fork'], ['sync', '--remote', 'fork']])
  expect(synced.status).toBe(409)
  expect(synced.body).toMatchObject({ error: 'stack_failed', message: 'could not push three: rejected' })
})

test('something working in a worktree that holds a stack branch holds the stack action back', async () => {
  const busy = new Set<string>()
  const { home, tucked, calls } = await stacked({ busy: () => [(id) => (busy.has(id) ? 'Claude is working in this worktree.' : null)] })
  busy.add(tucked.id)

  const res = await env!.svc.post(`/v1/worktrees/${home.id}/stack/sync`, {})

  expect(res.status).toBe(409)
  expect(res.body).toMatchObject({ error: 'worktree_busy', message: `${tucked.name}: Claude is working in this worktree.` })
  expect(calls).toEqual([])
})

test('once the lowest open pull request merges, the stack is synced from its highest worktree, once', async () => {
  const { repo, home, calls } = await stacked()
  env!.gh.state.pulls.set('acme/widgets', [{ number: 1, title: 'one', head: 'one', state: 'closed', merged_at: '2026-10-01T00:00:00Z' }])
  const events = await env!.svc.events()

  await env!.svc.post('/v1/github/sync', {})
  const synced = (await events.next((m) => m.channel === 'github:stack-synced')).payload as StackSynced
  await env!.svc.post('/v1/github/sync', {})

  expect(synced).toEqual({ projectId: home.projectId, worktreeId: home.id, pr: 1, ok: true, message: '#1 merged, so Gouda synced its stack.' })
  expect(calls).toEqual([['sync', '--remote', 'origin']])
  expect((JSON.parse(readFileSync(join(repo, '.git', 'gh-stack'), 'utf8')) as StackFile).stacks[0]!.branches[0]!.pullRequest).toEqual({ number: 1, merged: true })
  expect(existsSync(join(git(home.path, 'rev-parse', '--absolute-git-dir'), 'gh-stack'))).toBe(false)
  await waitFor(async () => ((await env!.svc.get('/v1/github/stacks')).body as ProjectStacks)[home.projectId]![0]!.members[0]!.merged)
  events.close()
})

const ghStackInstalled = (() => {
  try {
    execFileSync('gh', ['stack', '--help'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

test.skipIf(!ghStackInstalled)('the real gh stack commits to a lower branch from a linked worktree, with another holding a branch above it', async () => {
  env = await bootGitHub({ github: { stacksWatchMs: 20 } })
  const { repo, project } = await widgetsProject(env.svc)
  let base = 'main'
  for (const branch of ['one', 'two', 'three']) {
    git(repo, 'checkout', '-q', '-b', branch, base)
    writeFileSync(join(repo, `${branch}.txt`), `${branch}\n`)
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', branch)
    base = branch
  }
  execFileSync('gh', ['stack', 'init', '--base', 'main', 'one', 'two', 'three'], { cwd: repo, stdio: 'ignore', env: { ...process.env, GH_PROMPT_DISABLED: '1' } })
  git(repo, 'checkout', '-q', 'main')
  await waitFor(async () => ((await env!.svc.get('/v1/github/stacks')).body as ProjectStacks)[project.id])
  const home = await createWorktree(env.svc, project, { kind: 'branch', branch: 'three' })
  const tucked = await createWorktree(env.svc, project, { kind: 'branch', branch: 'two' })
  writeFileSync(join(home.path, 'README.md'), '# fixed\n')
  git(home.path, 'add', 'README.md')

  const res = await env.svc.post(`/v1/worktrees/${home.id}/stack/commit`, { member: 'one', message: 'Fix the readme', all: false })

  expect(res.body).toEqual({ message: 'Committed to one, and restacked the branches above it.', warning: null })
  expect(subjects(repo, 'three')).toEqual(['three', 'two', 'Fix the readme', 'one'])
  expect(status(home.path)).toBe('')
  expect(git(tucked.path, 'symbolic-ref', '--short', 'HEAD')).toBe('two')
}, 60_000)

test('a worktree off every stack has no stack to act on', async () => {
  const { project } = await stacked()
  const loose: Worktree = await createWorktree(env!.svc, project, { name: 'Loose' })
  expect((await env!.svc.post(`/v1/worktrees/${loose.id}/stack/push`, {})).body).toMatchObject({ error: 'not_stacked' })
})
