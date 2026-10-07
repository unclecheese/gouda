import { parseWorktreeList, type DiscoveredWorktree } from '@gouda/core/worktrees/list.ts'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { exec } from './exec.ts'

export class GitError extends Error {
  readonly stderr: string

  constructor(args: string[], stderr: string) {
    super(`git ${args.join(' ')} failed: ${stderr.trim() || 'unknown error'}`)
    this.stderr = stderr
  }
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

  async defaultBranch(cwd: string): Promise<string> {
    const remoteHead = await this.tryRun(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
    if (remoteHead) return remoteHead.replace(/^origin\//, '')
    for (const candidate of ['main', 'master', 'develop']) {
      if (await this.tryRun(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`])) return candidate
    }
    return (await this.currentBranch(cwd)) ?? 'main'
  }

  remoteUrl(cwd: string, remote = 'origin'): Promise<string | null> {
    return this.tryRun(cwd, ['remote', 'get-url', remote])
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

  async worktrees(cwd: string): Promise<DiscoveredWorktree[]> {
    return parseWorktreeList((await this.tryRun(cwd, ['worktree', 'list', '--porcelain'])) ?? '')
  }

  async status(cwd: string): Promise<GitStatus> {
    const out = await this.run(cwd, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all'])
    const status: GitStatus = { branch: null, dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: null }
    for (const line of out.split('\n')) {
      if (line.startsWith('# branch.head ')) {
        const head = line.slice(14)
        status.branch = head === '(detached)' ? null : head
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
      }
    }
    status.dirty = status.modified + status.untracked > 0
    return status
  }
}
