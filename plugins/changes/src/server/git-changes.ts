import { readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { exec } from '@gouda/server/exec.ts'
import { badRequest, conflict } from '@gouda/server/http.ts'
import type { ChangedFile, FileStatus } from '../contract/changes.ts'

const UNTRACKED_COUNT_LIMIT = 2 * 1024 * 1024

const CODES: Record<string, FileStatus> = { M: 'modified', T: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'added' }

export class GitChanges {
  readonly #env: NodeJS.ProcessEnv

  constructor(env: NodeJS.ProcessEnv) {
    this.#env = { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
  }

  async list(root: string): Promise<ChangedFile[]> {
    const status = await this.#git(root, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all'])
    const files = parseStatus(status.stdout)
    const counts = await this.#numstat(root)
    for (const file of files) {
      if (file.unstaged === 'untracked') {
        file.additions = await countLines(join(root, file.path))
      } else {
        const count = counts.get(file.path)
        if (count) Object.assign(file, count)
      }
    }
    return files.sort((a, b) => a.path.localeCompare(b.path))
  }

  async diff(root: string, path: string, staged: boolean): Promise<string> {
    const safe = safePath(root, path)
    if (!staged && (await this.#isUntracked(root, safe))) {
      return (await this.#git(root, ['diff', '--no-index', '--no-color', '--', '/dev/null', safe], [0, 1])).stdout
    }
    const args = staged ? ['diff', '--cached', '--no-color', '--', safe] : ['diff', '--no-color', '--', safe]
    return (await this.#git(root, args)).stdout
  }

  async stage(root: string, paths: string[]): Promise<void> {
    await this.#git(root, ['add', '-A', '--', ...safePaths(root, paths)])
  }

  async unstage(root: string, paths: string[]): Promise<void> {
    const safe = safePaths(root, paths)
    if (await this.#hasHead(root)) await this.#git(root, ['reset', '-q', 'HEAD', '--', ...safe], [0, 1])
    else await this.#git(root, ['rm', '-q', '--cached', '-r', '--', ...safe])
  }

  async commit(root: string, message: string, all: boolean): Promise<string> {
    const text = message.trim()
    if (!text) throw badRequest('message_required', 'A commit needs a message.')
    if (all) await this.#git(root, ['add', '-A'])
    const nothingStaged = (await this.#git(root, ['diff', '--cached', '--quiet'], [0, 1])).code === 0
    if (nothingStaged) throw conflict('nothing_staged', 'Nothing is staged to commit.')
    const result = await this.#git(root, ['commit', '-q', '-m', text], null)
    if (result.code !== 0) throw conflict('commit_failed', (result.stderr || result.stdout).trim() || 'git commit failed.')
    return (await this.#git(root, ['rev-parse', 'HEAD'])).stdout.trim()
  }

  async #numstat(root: string): Promise<Map<string, { additions: number; deletions: number }>> {
    const base = (await this.#hasHead(root)) ? ['diff', 'HEAD'] : ['diff', '--cached']
    const out = (await this.#git(root, [...base, '--numstat', '-z', '--no-renames'])).stdout
    const counts = new Map<string, { additions: number; deletions: number }>()
    for (const entry of out.split('\0')) {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(entry)
      if (!match) continue
      counts.set(match[3]!, { additions: Number(match[1]) || 0, deletions: Number(match[2]) || 0 })
    }
    return counts
  }

  async #isUntracked(root: string, path: string): Promise<boolean> {
    return (await this.#git(root, ['ls-files', '--error-unmatch', '--', path], null)).code !== 0
  }

  async #hasHead(root: string): Promise<boolean> {
    return (await this.#git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], null)).code === 0
  }

  async #git(root: string, args: string[], okCodes: number[] | null = [0]) {
    const result = await exec('git', args, { cwd: root, env: this.#env })
    if (okCodes && !okCodes.includes(result.code)) throw conflict('git_failed', result.stderr.trim() || `git ${args[0]} failed.`)
    return result
  }
}

export function parseStatus(out: string): ChangedFile[] {
  const entries = out.split('\0')
  const files: ChangedFile[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const kind = entry[0]
    if (kind === '?') {
      files.push({ path: entry.slice(2), staged: null, unstaged: 'untracked', additions: 0, deletions: 0 })
    } else if (kind === '1' || kind === '2') {
      const fields = entry.split(' ')
      const xy = fields[1]!
      const path = fields.slice(kind === '1' ? 8 : 9).join(' ')
      const file: ChangedFile = { path, staged: CODES[xy[0]!] ?? null, unstaged: CODES[xy[1]!] ?? null, additions: 0, deletions: 0 }
      if (kind === '2') file.from = entries[++i]
      files.push(file)
    } else if (kind === 'u') {
      const path = entry.split(' ').slice(10).join(' ')
      files.push({ path, staged: null, unstaged: 'conflicted', additions: 0, deletions: 0 })
    }
  }
  return files
}

function safePath(root: string, path: string): string {
  if (!path || isAbsolute(path)) throw badRequest('bad_path', 'Paths must be relative to the worktree.')
  const rel = relative(root, resolve(root, path))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw badRequest('bad_path', 'That path is outside the worktree.')
  return rel
}

function safePaths(root: string, paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) throw badRequest('paths_required', 'Pass at least one path.')
  return paths.map((p) => safePath(root, String(p)))
}

async function countLines(path: string): Promise<number> {
  try {
    const buf = await readFile(path)
    if (buf.length > UNTRACKED_COUNT_LIMIT || buf.includes(0)) return 0
    let lines = 0
    for (const byte of buf) if (byte === 10) lines++
    return buf.length && buf[buf.length - 1] !== 10 ? lines + 1 : lines
  } catch {
    return 0
  }
}
