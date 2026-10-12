import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { maskCredentials } from '@gouda/core/remotes.ts'
import { githubRepoFromRemote } from '@gouda/core/slug.ts'
import { parseWorktreeList, type DiscoveredWorktree } from '@gouda/core/worktrees/list.ts'
import type { GitOperation, GitStatus } from '@gouda/protocol/domain.ts'
import { exec } from './exec.ts'

export class GitError extends Error {
  readonly stderr: string

  constructor(args: string[], stderr: string) {
    super(`git ${args.join(' ')} failed: ${stderr.trim() || 'unknown error'}`)
    this.stderr = stderr
  }
}

/** Goes before a git command that talks to a remote, so no remote URL can run a command through the `ext::` transport. */
export const NO_EXT_TRANSPORT = ['-c', 'protocol.ext.allow=never']

/** A remote as git config has it, with credentials masked in its URLs. */
export type GitRemote = { name: string; fetchUrl: string; pushUrl: string; githubRepo: string | null }

export type PushFailure = 'rejected' | 'lease_stale' | 'no_remote' | 'auth'

/** A push that failed for a reason the user can act on. Anything else fails as a `GitError`. */
export class PushError extends Error {
  readonly reason: PushFailure
  /** The remote the push went to. */
  readonly remote: string
  readonly stderr: string
  /** For a rejected push: the remote's copy was once this branch, which was rebased or amended since. */
  readonly rewritten: boolean

  constructor(reason: PushFailure, remote: string, stderr = '', rewritten = false) {
    super(`git push failed: ${reason}`)
    this.reason = reason
    this.remote = remote
    this.stderr = stderr
    this.rewritten = rewritten
  }
}

/** Why a command that talks to a remote couldn't reach it, read from its stderr: there's no such remote, or it refused the credentials. */
export function remoteFailure(stderr: string): 'no_remote' | 'auth' | null {
  if (/does not appear to be a git repository|No configured push destination|No such remote/i.test(stderr)) return 'no_remote'
  if (/Authentication failed|could not read (Username|Password)|Permission denied|Host key verification failed|returned error: 40[13]/i.test(stderr)) return 'auth'
  return null
}

/** Why a `git push` failed, read from its stderr, when it's a reason the user can act on. */
function pushFailure(stderr: string): PushFailure | null {
  if (/\(stale info\)/.test(stderr)) return 'lease_stale'
  if (/! \[(remote )?rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(stderr)) return 'rejected'
  return remoteFailure(stderr)
}

export class Git {
  readonly #env: NodeJS.ProcessEnv

  constructor(env: NodeJS.ProcessEnv) {
    this.#env = { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
  }

  async run(cwd: string, args: string[], options: { timeoutMs?: number } = {}): Promise<string> {
    const result = await exec('git', args, { cwd, env: this.#env, timeoutMs: options.timeoutMs })
    if (result.code !== 0) throw new GitError(args, result.stderr)
    return result.stdout
  }

  async tryRun(cwd: string, args: string[]): Promise<string | null> {
    const result = await exec('git', args, { cwd, env: this.#env })
    return result.code === 0 ? result.stdout.trim() : null
  }

  toplevel(cwd: string): Promise<string | null> {
    return this.tryRun(cwd, ['rev-parse', '--show-toplevel'])
  }

  currentBranch(cwd: string): Promise<string | null> {
    return this.tryRun(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  }

  /**
   * What `remote`'s HEAD points at as last fetched, else, when `ask` is set, as the remote answers now, else main, master
   * or develop, whichever `remote` has, then whichever exists locally.
   */
  async defaultBranch(cwd: string, remote: string, options: { ask?: boolean } = {}): Promise<string> {
    const remoteHead = await this.tryRun(cwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`])
    if (remoteHead?.startsWith(`${remote}/`)) return remoteHead.slice(remote.length + 1)
    const answered = options.ask ? await this.#remoteHead(cwd, remote) : null
    if (answered) return answered
    for (const ref of [`refs/remotes/${remote}/`, 'refs/heads/']) {
      for (const candidate of ['main', 'master', 'develop']) {
        if (await this.tryRun(cwd, ['rev-parse', '--verify', '--quiet', `${ref}${candidate}`])) return candidate
      }
    }
    return (await this.currentBranch(cwd)) ?? 'main'
  }

  /** The branch `remote` says its HEAD points at, or null when it can't be reached or doesn't say. */
  async #remoteHead(cwd: string, remote: string): Promise<string | null> {
    const result = await exec('git', [...NO_EXT_TRANSPORT, 'ls-remote', '--symref', remote, 'HEAD'], { cwd, env: this.#env, timeoutMs: 15_000 })
    if (result.code !== 0) return null
    return result.stdout.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1] ?? null
  }

  /** The ref a branch's own commits are counted against: `remote`'s copy of `base` when there is one, the local branch otherwise. */
  async baseRef(cwd: string, base: string, remote = 'origin'): Promise<string | null> {
    for (const ref of [`refs/remotes/${remote}/${base}`, `refs/heads/${base}`]) {
      if (await this.tryRun(cwd, ['rev-parse', '--verify', '--quiet', ref])) return ref
    }
    return null
  }

  remoteUrl(cwd: string, remote = 'origin'): Promise<string | null> {
    return this.tryRun(cwd, ['remote', 'get-url', remote])
  }

  /** The repo's remotes, in config order. A remote's GitHub repo is read from its URL as written, else as `insteadOf` rewrites it. */
  async remotes(cwd: string): Promise<GitRemote[]> {
    const config = await this.#remoteConfig(cwd)
    return Promise.all([...config].filter(([, keys]) => keys.url).map(async ([name, keys]) => {
      const url = keys.url!
      const githubRepo = githubRepoFromRemote(url) ?? githubRepoFromRemote((await this.remoteUrl(cwd, name)) ?? '')
      return { name, fetchUrl: maskCredentials(url), pushUrl: maskCredentials(keys.pushurl ?? url), githubRepo }
    }))
  }

  /** The repo's remote called `name`, or null when it has none by that name. */
  async remote(cwd: string, name: string): Promise<GitRemote | null> {
    return (await this.remotes(cwd)).find((remote) => remote.name === name) ?? null
  }

  /** The remote `gh repo set-default` marked as the base, else origin. */
  async baseRemote(cwd: string): Promise<string> {
    const config = await this.#remoteConfig(cwd)
    return [...config].find(([, keys]) => keys['gh-resolved'] === 'base' && keys.url)?.[0] ?? 'origin'
  }

  /** Each remote's settings, by name, in config order. */
  async #remoteConfig(cwd: string): Promise<Map<string, Record<string, string>>> {
    const out = await exec('git', ['config', '-z', '--get-regexp', '^remote\\.'], { cwd, env: this.#env })
    const remotes = new Map<string, Record<string, string>>()
    for (const entry of out.code === 0 ? out.stdout.split('\0') : []) {
      const cut = entry.indexOf('\n')
      const key = cut < 0 ? entry : entry.slice(0, cut)
      const dot = key.lastIndexOf('.')
      if (!key.startsWith('remote.') || dot <= 7) continue
      const name = key.slice(7, dot)
      const keys = remotes.get(name) ?? {}
      keys[key.slice(dot + 1)] ??= cut < 0 ? '' : entry.slice(cut + 1)
      remotes.set(name, keys)
    }
    return remotes
  }

  /**
   * Where `branch` pushes to: `branch.<b>.pushRemote`, then `remote.pushDefault`, then origin. The remote the branch
   * tracks is skipped, so a branch cut from `upstream/main` still publishes to origin. Left out, `branch` is the one checked out.
   */
  async pushRemote(cwd: string, branch?: string | null): Promise<string> {
    const name = branch === undefined ? await this.currentBranch(cwd) : branch
    return (name && (await this.tryRun(cwd, ['config', '--get', `branch.${name}.pushRemote`])))
      || (await this.tryRun(cwd, ['config', '--get', 'remote.pushDefault']))
      || 'origin'
  }

  /** Makes `branch` push to `remote` from now on, whatever it tracks. */
  async setPushRemote(cwd: string, branch: string, remote: string): Promise<void> {
    await this.run(cwd, ['config', `branch.${branch}.pushRemote`, remote])
  }

  async branchExists(cwd: string, branch: string): Promise<boolean> {
    return (await this.tryRun(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) != null
  }

  async localBranches(cwd: string): Promise<string[]> {
    const out = await this.tryRun(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
    return out ? out.split('\n').filter(Boolean) : []
  }

  /** Local and remote-tracking branches, most recently committed first. */
  async branchRefs(cwd: string): Promise<Array<{ branch: string; remote: string | null; updatedAt: number }>> {
    const out = await this.tryRun(cwd, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%09%(committerdate:unix)', 'refs/heads', 'refs/remotes'])
    return (out ? out.split('\n') : []).flatMap((line): Array<{ branch: string; remote: string | null; updatedAt: number }> => {
      const [ref, at] = line.split('\t')
      const updatedAt = Number(at) * 1000
      if (ref?.startsWith('refs/heads/')) return [{ branch: ref.slice(11), remote: null, updatedAt }]
      const match = ref?.match(/^refs\/remotes\/([^/]+)\/(.+)$/)
      return match && match[2] !== 'HEAD' ? [{ branch: match[2]!, remote: match[1]!, updatedAt }] : []
    })
  }

  async remoteBranches(cwd: string): Promise<Array<{ display: string; bare: string }>> {
    const out = await this.tryRun(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])
    return (out ? out.split('\n') : [])
      .filter((ref) => ref && !ref.endsWith('/HEAD') && ref.includes('/'))
      .map((display) => ({ display, bare: display.slice(display.indexOf('/') + 1) }))
  }

  /** Brings `remote`'s copy of `branch` up to date, as its remote-tracking branch. */
  async fetchBranch(cwd: string, branch: string, remote = 'origin'): Promise<void> {
    await this.run(cwd, [...NO_EXT_TRANSPORT, 'fetch', '--no-tags', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], { timeoutMs: 120_000 })
  }

  /**
   * Fetches pull request `number`'s head as GitHub keeps it on `remote`, into a ref of Gouda's own, which it returns.
   * FETCH_HEAD is left alone, since every worktree shares it.
   */
  async fetchPull(cwd: string, number: number, remote = 'origin'): Promise<string> {
    const ref = `refs/gouda/pull/${number}`
    await this.run(cwd, [...NO_EXT_TRANSPORT, 'fetch', '--no-tags', '--no-write-fetch-head', '--quiet', remote, `+refs/pull/${number}/head:${ref}`], { timeoutMs: 120_000 })
    return ref
  }

  async worktrees(cwd: string): Promise<DiscoveredWorktree[]> {
    return parseWorktreeList((await this.tryRun(cwd, ['worktree', 'list', '--porcelain'])) ?? '')
  }

  /**
   * Pushes the current branch to the branch of the same name on its push remote, with the user's own credentials,
   * and makes that its upstream. Whatever the branch tracked before, such as the base it was cut from, is left alone.
   * `force` replaces the remote's copy only while it's still what the last fetch saw of it. `remote` pushes there
   * instead, and once that push succeeds keeps it as the branch's push remote; it has to be one of the repo's remotes.
   */
  async push(cwd: string, options: { force?: boolean; remote?: string } = {}): Promise<void> {
    const branch = await this.currentBranch(cwd)
    if (!branch) throw new GitError(['push'], 'HEAD is detached, so there is no branch to push.')
    const current = await this.pushRemote(cwd, branch)
    const remote = options.remote ?? current
    if (!(await this.remoteUrl(cwd, remote))) throw new PushError('no_remote', remote)
    const seen = options.force ? ((await this.tryRun(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`])) ?? '') : null
    const lease = seen == null ? [] : [`--force-with-lease=refs/heads/${branch}:${seen}`]
    const args = [...NO_EXT_TRANSPORT, 'push', '--set-upstream', ...lease, remote, `HEAD:refs/heads/${branch}`]
    const result = await exec('git', args, { cwd, env: this.#env, timeoutMs: 120_000 })
    if (result.code === 0) {
      if (remote !== current) await this.setPushRemote(cwd, branch, remote)
      return
    }
    const reason = pushFailure(result.stderr)
    if (!reason) throw new GitError(args, result.stderr)
    throw new PushError(reason, remote, result.stderr, reason === 'rejected' && (await this.#rewritten(cwd, branch, remote)))
  }

  /**
   * Whether the branch dropped commits it once shared with `remote`'s copy, by a rebase or an amend.
   * The copy as last fetched has to be off HEAD's history, and every commit on it once on the local branch.
   */
  async #rewritten(cwd: string, branch: string, remote: string): Promise<boolean> {
    const theirs = `refs/remotes/${remote}/${branch}`
    if ((await this.tryRun(cwd, ['rev-parse', '--verify', '--quiet', theirs])) == null) return false
    if ((await this.tryRun(cwd, ['merge-base', '--is-ancestor', theirs, 'HEAD'])) != null) return false
    const past = (await this.tryRun(cwd, ['log', '--walk-reflogs', '--format=%H', '-n', '100', `refs/heads/${branch}`]))?.split('\n').filter(Boolean) ?? []
    if (!past.length) return false
    return (await this.tryRun(cwd, ['rev-list', '--count', theirs, '--not', ...past])) === '0'
  }

  async status(cwd: string): Promise<GitStatus> {
    const out = await this.run(cwd, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all'])
    const status: GitStatus = { branch: null, head: null, dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: null, remote: null, operation: null, conflicted: 0 }
    for (const line of out.split('\n')) {
      if (line.startsWith('# branch.head ')) {
        const head = line.slice(14)
        status.branch = head === '(detached)' ? null : head
      } else if (line.startsWith('# branch.oid ')) {
        const oid = line.slice(13)
        status.head = oid === '(initial)' ? null : oid
      } else if (line.startsWith('# branch.upstream ')) {
        status.upstream = line.slice(18)
      } else if (line.startsWith('# branch.ab ')) {
        const [ahead, behind] = line.slice(12).split(' ')
        status.ahead = Math.abs(Number(ahead))
        status.behind = Math.abs(Number(behind))
      } else if (line.startsWith('? ')) {
        status.untracked++
      } else if (/^[12u] /.test(line)) {
        status.modified++
        if (line.startsWith('u ')) status.conflicted++
      }
    }
    status.dirty = status.modified + status.untracked > 0
    const gitDir = await this.tryRun(cwd, ['rev-parse', '--absolute-git-dir'])
    if (gitDir) {
      const stopped = await operationIn(gitDir)
      status.operation = stopped.operation
      status.branch ??= stopped.branch
    }
    if (status.branch) {
      status.remote = await this.pushRemote(cwd, status.branch)
      if (status.upstream !== `${status.remote}/${status.branch}`) Object.assign(status, await this.#againstPush(cwd, status.branch, status.remote))
    }
    return status
  }

  /** How the branch stands against `remote`'s copy of it, which is where a push sends it, whatever it tracks. */
  async #againstPush(cwd: string, branch: string, remote: string): Promise<Pick<GitStatus, 'upstream' | 'ahead' | 'behind'>> {
    const counts = await this.tryRun(cwd, ['rev-list', '--left-right', '--count', `HEAD...refs/remotes/${remote}/${branch}`])
    if (!counts) return { upstream: null, ahead: 0, behind: 0 }
    const [ahead, behind] = counts.split(/\s+/).map(Number)
    return { upstream: `${remote}/${branch}`, ahead: ahead ?? 0, behind: behind ?? 0 }
  }
}

/** The operation stopped partway in a worktree's git dir, and while it's a rebase, the branch being rebased. */
export async function operationIn(gitDir: string): Promise<{ operation: GitOperation | null; branch: string | null }> {
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    if (!(await exists(join(gitDir, dir)))) continue
    // `git am` stops in rebase-apply too, marked by `applying`.
    if (await exists(join(gitDir, dir, 'applying'))) break
    const head = await readFile(join(gitDir, dir, 'head-name'), 'utf8').catch(() => '')
    return { operation: 'rebase', branch: head.trim().startsWith('refs/heads/') ? head.trim().slice(11) : null }
  }
  for (const [file, operation] of HEADS) {
    if (await exists(join(gitDir, file))) return { operation, branch: null }
  }
  return { operation: null, branch: null }
}

/** The file each operation that isn't a rebase leaves in the git dir while it's stopped. */
const HEADS: Array<[string, GitOperation]> = [
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
]

const exists = (path: string) => stat(path).then(() => true, () => false)
