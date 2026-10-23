// A gh stack to act on in tests: one › two › three, each adding a file, and a stand-in for `gh stack` itself.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GhStack } from '../src/server/stack-ops.ts'

export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const tryGit = (cwd: string, ...args: string[]) => {
  try {
    git(cwd, ...args)
    return true
  } catch {
    return false
  }
}

export type StackFile = { schemaVersion?: number; stacks: Array<{ trunk?: { branch: string }; branches: Array<{ branch: string; pullRequest?: { number: number; merged?: boolean } }> }> }

/**
 * Stands in for `gh stack`. Like the real one, it reads its file from the worktree's own git folder, and its rebase
 * checks each branch out in turn, so it fails on one another worktree has. It restacks each branch onto the one below
 * with plain git. Init adds a stack of the branches named, sync marks the lowest pull request merged, and push is only
 * noted.
 */
export function fakeGhStack(calls: string[][], answers: Partial<Record<string, { code: number; output: string }>> = {}): GhStack {
  let before = new Map<string, string>()
  let home = ''
  return async (cwd, args) => {
    calls.push(args)
    const answer = answers[args[0]!]
    if (answer) return answer
    const path = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'gh-stack')
    if (args[0] === 'init') {
      const [, , trunk, ...named] = args
      const missing = named.find((branch) => !tryGit(cwd, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`))
      if (missing) return { code: 1, output: `✗ branch "${missing}" does not exist` }
      const held: StackFile = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { schemaVersion: 1, stacks: [] }
      held.stacks.push({ trunk: { branch: trunk! }, branches: named.map((branch) => ({ branch })) })
      writeFileSync(path, JSON.stringify(held))
      return { code: 0, output: `✓ Created stack with ${named.length} branches` }
    }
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

export const status = (cwd: string) => execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trimEnd()
export const subjects = (repo: string, branch: string) => git(repo, 'log', '--format=%s', `main..${branch}`).split('\n')

/** Builds one › two › three off main in `repo`, each adding `<branch>.txt`, with gh stack's file naming pull requests #1 to #3, and leaves main checked out. */
export function buildStack(repo: string): void {
  buildBranches(repo)
  writeFileSync(join(repo, '.git', 'gh-stack'), JSON.stringify({
    schemaVersion: 1,
    stacks: [{ trunk: { branch: 'main' }, branches: ['one', 'two', 'three'].map((branch, i) => ({ branch, pullRequest: { number: i + 1 } })) }],
  }))
}

/** Builds one › two › three off main in `repo`, each adding `<branch>.txt`, and leaves main checked out. */
export function buildBranches(repo: string): void {
  let base = 'main'
  for (const branch of ['one', 'two', 'three']) {
    git(repo, 'checkout', '-q', '-b', branch, base)
    writeFileSync(join(repo, `${branch}.txt`), `${branch}\n`)
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', branch)
    base = branch
  }
  git(repo, 'checkout', '-q', 'main')
}
