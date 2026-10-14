import { createHash } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import { conflictKind, conflictMarkers, conflictSides, type ConflictFacts, type ConflictKind, type ConflictSides, type NamedCommit } from '@gouda/core/conflicts.ts'
import { buildPatch, diffLines, isChange, type PatchRefusal } from '@gouda/core/diff-lines.ts'
import { exec } from '@gouda/server/exec.ts'
import { NO_EXT_TRANSPORT, operationIn, remoteFailure } from '@gouda/server/git.ts'
import { badRequest, conflict, HttpError } from '@gouda/server/http.ts'
import type { GitOperation } from '@gouda/protocol/domain.ts'
import type {
  ChangedFile,
  CommitDetail,
  CommitFileChange,
  CommitLog,
  ConflictFile,
  Conflicts,
  FileDiff,
  FileStatus,
  LinesRequest,
  LogCommit,
  Stash,
  SwitchRequest,
} from '../contract/changes.ts'
import { splitPatch, type CommitFile } from './commit-message.ts'

const UNTRACKED_COUNT_LIMIT = 2 * 1024 * 1024

/** What git says when a resolved commit has nothing left to commit. */
const EMPTY_COMMIT = /No changes - did you forget to use 'git add'|nothing to commit|previous cherry-pick is now empty/i

const SHA = /^[0-9a-f]{7,64}$/i

/** For the conflicts Gouda starts itself, markers that carry the base too. */
const ZDIFF3 = ['-c', 'merge.conflictStyle=zdiff3']

/** The operations whose stopped commit Skip can drop. */
const SKIPPABLE: ReadonlySet<GitOperation> = new Set(['rebase', 'cherry-pick', 'revert'])

/** The refs history names: local branches, every remote's branches and tags. */
const DECORATED = ['--decorate=full', '--decorate-refs=refs/heads', '--decorate-refs=refs/remotes', '--decorate-refs=refs/tags']

const CODES: Record<string, FileStatus> = { M: 'modified', T: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'added' }

/** Why a git command failed, as a code the routes turn into what the user reads. */
export type GitFailureCode =
  | 'pull_not_fast_forward'
  | 'pull_conflict'
  | 'rebase_dirty'
  | 'rebase_conflict'
  | 'rebase_empty'
  | 'operation_in_progress'
  | 'no_operation'
  | 'no_remote'
  | 'no_upstream'
  | 'auth'
  | 'timeout'
  | 'worktree_busy'
  | 'diff_stale'
  | 'stash_dirty'
  | 'stash_gone'
  | 'switch_dirty'
  | 'branch_in_use'
  | 'branch_exists'
  | 'conflicts_unresolved'
  | 'conflict_markers'
  | 'not_conflicted'
  | 'no_stage'
  | 'git_failed'

/**
 * What a failure's message names: the operation in progress, what to do once the tree is clean, the worktree a branch
 * is checked out in, the file with conflict markers left and how many, or the remote a pull went to.
 */
export type GitFailureDetail = {
  operation?: GitOperation
  next?: 'pull' | 'rebase' | 'merge'
  path?: string
  markers?: number
  remote?: string
  branch?: string
  /** The remote-tracking branch a local branch tracks, such as `upstream/main`. */
  tracks?: string
}

export class GitFailure extends Error {
  readonly code: GitFailureCode
  readonly stderr: string
  /** The command talked to a remote. */
  readonly network: boolean
  readonly detail: GitFailureDetail

  constructor(code: GitFailureCode, stderr = '', network = false, detail: GitFailureDetail = {}) {
    super(`git failed: ${code}`)
    this.code = code
    this.stderr = stderr
    this.network = network
    this.detail = detail
  }
}

/** How long a git command may run: one that stays in the worktree, and one that talks to a remote. */
export type GitTimeouts = { localMs: number; networkMs: number }

const TIMEOUTS: GitTimeouts = { localMs: 30_000, networkMs: 120_000 }

/**
 * `ok` is the exit codes that succeed, or null for any. `network` is for a command that talks to a remote, and `slow`
 * for one that may run as long. `input` goes to its stdin.
 */
type GitOptions = { ok?: number[] | null; network?: boolean; slow?: boolean; input?: string | Buffer }

/**
 * Diff flags no user config can change, so the diff shown and the patch built from it are the same text: no colour,
 * external diff or textconv, three lines of context, a/ and b/ prefixes, and blank context lines kept as a space.
 */
const FIXED_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '-U3', '--src-prefix=a/', '--dst-prefix=b/', '--no-relative']
const KEEP_BLANK_CONTEXT = ['-c', 'diff.suppressBlankEmpty=false']
const FIXED_DIFF = [...KEEP_BLANK_CONTEXT, 'diff', ...FIXED_FLAGS]

/** How `git show` reads a commit's changes: renames found, a merge against its first parent, and the root commit as a creation. */
const SHOW = ['show', '--format=', '--no-show-signature', '-M', '--diff-merges=first-parent', '--root']

const APPLY: Record<LinesRequest['action'], string[]> = { stage: ['--cached'], unstage: ['--cached', '-R'], discard: ['-R'] }

/** What a refused patch of selected lines says. */
export const REFUSALS: Record<PatchRefusal, string> = {
  bad_lines: 'Select at least one added or removed line.',
  whole_hunk_only: 'Lines next to a missing final newline go with their whole hunk.',
}

export class GitChanges {
  readonly #env: NodeJS.ProcessEnv
  readonly #timeouts: GitTimeouts

  constructor(env: NodeJS.ProcessEnv, timeouts: Partial<GitTimeouts> = {}) {
    // Continuing an operation would otherwise open an editor for the commit message, and wait on it.
    this.#env = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', LC_ALL: 'C' }
    this.#timeouts = { ...TIMEOUTS, ...timeouts }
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

  /** The file's diff, staged or in the working tree. A staged rename passes its old path `from`, so it diffs as a rename. */
  async diff(root: string, path: string, staged: boolean, from?: string): Promise<FileDiff> {
    const safe = safePath(root, path)
    if (!staged && (await this.#isUntracked(root, safe))) {
      return fileDiff((await this.#bytes(root, [...FIXED_DIFF, '--no-index', '--', '/dev/null', safe], { ok: [0, 1] })).stdout, false)
    }
    const renamed = staged && from != null
    const paths = renamed ? [safe, safePath(root, from)] : [safe]
    return fileDiff((await this.#bytes(root, [...FIXED_DIFF, ...(staged ? ['--cached'] : []), renamed ? '-M' : '--no-renames', '--', ...literal(paths)])).stdout, renamed)
  }

  /**
   * Stages, unstages or discards the selected rows of the diff the client was shown, refusing with `diff_stale` when
   * the file's diff no longer matches its digest, or when the patch no longer applies.
   */
  async lines(root: string, request: LinesRequest): Promise<void> {
    if (request.action === 'discard') await this.#refuseOperation(root)
    const current = await this.diff(root, request.path, request.side === 'staged', request.from)
    if (current.digest !== request.digest) throw new GitFailure('diff_stale')
    // Discarding part of a new file would leave the rest of it as a file git still doesn't track.
    if (!current.lineControls || (request.action === 'discard' && /^new file mode /m.test(current.diff))) {
      throw badRequest('whole_file_only', 'Only the whole file can be changed.')
    }
    const built = buildPatch(current.diff, request.lines, request.action)
    if ('refused' in built) throw badRequest(built.refused, REFUSALS[built.refused])
    if (request.action === 'discard' && (await this.#rewritesEndings(root, safePath(root, request.path)))) {
      throw badRequest('mixed_line_endings', 'This file mixes Windows and Unix line endings, so only the whole file can be discarded.')
    }
    const result = await this.#git(root, ['apply', ...APPLY[request.action], '--recount', '--whitespace=nowarn', '-'], { ok: null, input: built.patch })
    if (result.code !== 0) throw new GitFailure(INDEX_LOCKED.test(result.stderr) ? 'worktree_busy' : 'diff_stale', result.stderr)
  }

  /** Stages `paths`, refusing with `conflict_markers` a conflicted file at or under one that still has markers in it, unless `force`. */
  async stage(root: string, paths: string[], force = false): Promise<void> {
    const safe = safePaths(root, paths)
    if (!force) await this.#refuseMarkers(root, safe)
    await this.#git(root, ['add', '-A', '--', ...literal(safe)])
  }

  async #refuseMarkers(root: string, paths: string[]): Promise<void> {
    for (const entry of await this.#unmerged(root)) {
      if (!paths.some((path) => entry.path === path || entry.path.startsWith(`${path}/`))) continue
      const { count } = await markersIn(join(root, entry.path))
      if (count) throw new GitFailure('conflict_markers', '', false, { path: entry.path, markers: count })
    }
  }

  async unstage(root: string, paths: string[]): Promise<void> {
    const safe = literal(safePaths(root, paths))
    if (await this.#hasHead(root)) await this.#git(root, ['reset', '-q', 'HEAD', '--', ...safe], { ok: [0, 1] })
    else await this.#git(root, ['rm', '-q', '--cached', '-r', '--', ...safe])
  }

  /**
   * Puts `paths`, and a rename's old path `from`, back as the last commit has them, in both the index and the
   * working tree; restoring only the working tree would copy a staged change back out of the index. Untracked
   * paths are deleted, and ignored ones are left alone.
   */
  async discard(root: string, paths: string[], from?: string): Promise<void> {
    const safe = safePaths(root, from == null ? paths : [...paths, from])
    await this.#refuseOperation(root)
    const untracked = (await this.#git(root, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...literal(safe)])).stdout.split('\0').filter(Boolean)
    const tracked = safe.filter((path) => !untracked.includes(path))
    if (tracked.length) {
      if (await this.#hasHead(root)) await this.#git(root, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...literal(tracked)])
      else await this.#git(root, ['rm', '-q', '-f', '-r', '--', ...literal(tracked)])
    }
    if (untracked.length) await this.#git(root, ['clean', '-q', '-f', '--', ...literal(untracked)])
  }

  /** Puts every tracked file back as the last commit has it and deletes untracked files, leaving ignored ones. */
  async discardAll(root: string): Promise<void> {
    await this.#refuseOperation(root)
    if (await this.#hasHead(root)) await this.#git(root, ['reset', '-q', '--hard', 'HEAD'])
    else await this.#git(root, ['read-tree', '--empty'])
    await this.#git(root, ['clean', '-q', '-f', '-d'])
  }

  /** The last commit, whose message an amend starts from. */
  async head(root: string): Promise<{ sha: string; message: string }> {
    const out = (await this.#git(root, ['log', '-1', '--format=%H%n%B'])).stdout
    const cut = out.indexOf('\n')
    return { sha: out.slice(0, cut), message: out.slice(cut + 1).trimEnd() }
  }

  /**
   * A page of history from `head`, or from HEAD when it's left out. `baseRef` is what `onBase` is measured against, and
   * `pushRemote` the remote `pushed` is, or null when there's none to push to.
   */
  async log(root: string, options: { head?: string; skip: number; limit: number; baseRef: string | null; pushRemote: string | null }): Promise<Omit<CommitLog, 'base' | 'pushRemote'>> {
    const head = options.head ? await this.#commit(root, options.head) : (await this.#git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { ok: null })).stdout.trim() || null
    if (!head) return { head: null, commits: [], more: false }
    const format = '--format=%H%x1f%P%x1f%an%x1f%at%x1f%D%x1f%s%x1e'
    const args = ['log', '--no-color', format, ...DECORATED, `--skip=${options.skip}`, `--max-count=${options.limit + 1}`, head]
    const [out, offBase, unpushed] = await Promise.all([
      this.#git(root, args),
      options.baseRef ? this.#notOn(root, head, options.baseRef) : null,
      options.pushRemote ? this.#notOn(root, head, `--remotes=${options.pushRemote}`) : null,
    ])
    const commits = out.stdout.split('\x1e').map((record) => record.replace(/^\n/, '')).filter(Boolean).map((record): LogCommit => {
      const [sha = '', parents = '', author = '', at = '', refs = '', subject = ''] = record.split('\x1f')
      return {
        sha,
        parents: parents.split(' ').filter(Boolean),
        subject,
        author,
        at: Number(at) * 1000,
        refs: decorations(refs),
        pushed: unpushed ? !unpushed.has(sha) : null,
        onBase: offBase ? !offBase.has(sha) : false,
      }
    })
    return { head, commits: commits.slice(0, options.limit), more: commits.length > options.limit }
  }

  /** A commit's message, author and the files it changed. */
  async commitDetail(root: string, sha: string): Promise<CommitDetail> {
    const commit = await this.#commit(root, sha)
    const [meta, files] = await Promise.all([
      this.#git(root, ['show', '-s', '--no-show-signature', '--format=%P%x1f%an%x1f%ae%x1f%at%x1f%B', commit]),
      this.#changed(root, commit),
    ])
    const [parents = '', author = '', email = '', at = '', message = ''] = meta.stdout.split('\x1f')
    return { sha: commit, parents: parents.split(' ').filter(Boolean), author, email, at: Number(at) * 1000, message: message.trimEnd(), files }
  }

  /** The files `commit` changed against its first parent, each marked by whether the worktree has it now. */
  async #changed(root: string, commit: string): Promise<CommitFileChange[]> {
    const [names, counts] = await Promise.all([
      this.#git(root, [...SHOW, '--no-color', '-z', '--name-status', commit]),
      this.#git(root, [...SHOW, '--no-color', '-z', '--numstat', commit]),
    ])
    const files = commitFiles(names.stdout, counts.stdout)
    await Promise.all(files.map(async (file) => (file.onDisk = await lstat(join(root, file.path)).then(() => true, () => false))))
    return files
  }

  /** One file's diff in a commit, read with fixed flags. A rename passes its old path `from`, so it diffs as a rename. */
  async commitDiff(root: string, sha: string, path: string, from?: string): Promise<string> {
    const commit = await this.#commit(root, sha)
    const paths = from == null ? [safePath(root, path)] : [safePath(root, path), safePath(root, from)]
    return (await this.#git(root, [...KEEP_BLANK_CONTEXT, ...SHOW, ...FIXED_FLAGS, commit, '--', ...literal(paths)])).stdout
  }

  /** The files the worktree changes against where its branch left `baseRef`, or null when they share no commit. */
  async branchChanges(root: string, baseRef: string): Promise<{ mergeBase: string; files: CommitFileChange[] } | null> {
    const mergeBase = await this.#mergeBase(root, baseRef)
    if (!mergeBase) return null
    const [names, counts, untracked] = await Promise.all([
      this.#git(root, ['diff', '-M', '--no-color', '-z', '--name-status', mergeBase]),
      this.#git(root, ['diff', '-M', '--no-color', '-z', '--numstat', mergeBase]),
      this.#git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
    ])
    const files = commitFiles(names.stdout, counts.stdout)
    for (const path of untracked.stdout.split('\0').filter(Boolean)) {
      files.push({ path, status: 'untracked', additions: await countLines(join(root, path)), deletions: 0, onDisk: true })
    }
    await Promise.all(files.map(async (file) => (file.onDisk = await lstat(join(root, file.path)).then(() => true, () => false))))
    return { mergeBase, files: files.sort((a, b) => a.path.localeCompare(b.path)) }
  }

  /** One file's diff against where the branch left `baseRef`. A rename passes its old path `from`, so it diffs as a rename. */
  async branchDiff(root: string, baseRef: string, path: string, from?: string): Promise<string> {
    const safe = safePath(root, path)
    const onDisk = await lstat(join(root, safe)).then(() => true, () => false)
    if (from == null && onDisk && (await this.#isUntracked(root, safe))) {
      return (await this.#git(root, [...FIXED_DIFF, '--no-index', '--', '/dev/null', safe], { ok: [0, 1] })).stdout
    }
    const mergeBase = await this.#mergeBase(root, baseRef)
    if (!mergeBase) return ''
    const paths = from == null ? [safe] : [safe, safePath(root, from)]
    return (await this.#git(root, [...FIXED_DIFF, from == null ? '--no-renames' : '-M', mergeBase, '--', ...literal(paths)])).stdout
  }

  async #mergeBase(root: string, ref: string): Promise<string | null> {
    return (await this.#git(root, ['merge-base', 'HEAD', ref], { ok: null })).stdout.trim() || null
  }

  /** The repo's stashes, newest first. Every worktree of the repo shares the one list. */
  async stashes(root: string): Promise<Stash[]> {
    const out = (await this.#git(root, ['stash', 'list', '--format=%H%x1f%ct%x1f%gs%x1e'])).stdout
    return out.split('\x1e').map((record) => record.replace(/^\n/, '')).filter(Boolean).map((record, index) => {
      const [sha = '', at = '', subject = ''] = record.split('\x1f')
      return { sha, index, ...stashSubject(subject), at: Number(at) * 1000 }
    })
  }

  /**
   * Stashes the tracked changes and untracked files, leaving ignored ones, and returns the stash's SHA. Git exits
   * cleanly when there's nothing to stash, so that's read from the stash ref not moving.
   */
  async stash(root: string, message?: string): Promise<string> {
    await this.#refuseOperation(root)
    await this.#refuseConflicts(root)
    const before = await this.#stashRef(root)
    await this.#git(root, ['stash', 'push', '-q', '-u', ...(message ? ['-m', message] : [])], { slow: true })
    const after = await this.#stashRef(root)
    if (!after || after === before) throw badRequest('nothing_to_stash', 'Nothing to stash.')
    return after
  }

  /**
   * Applies the stash `sha` names onto a clean tree, then drops it when `pop`. A conflict isn't a failure: it leaves
   * the files conflicted and the stash kept.
   */
  async applyStash(root: string, sha: string, pop: boolean): Promise<{ conflicted: boolean }> {
    await this.#refuseOperation(root)
    if ((await this.#git(root, ['status', '--porcelain'])).stdout.trim()) throw new GitFailure('stash_dirty')
    await this.#stashAt(root, sha)
    const result = await this.#git(root, [...ZDIFF3, 'stash', 'apply', '-q', sha], { ok: null, slow: true })
    if (result.code === 0) {
      if (pop) await this.dropStash(root, sha)
      return { conflicted: false }
    }
    if (await this.#conflicted(root)) return { conflicted: true }
    throw new GitFailure(failureCode(result.stderr, false), result.stderr.trim() || 'git stash apply failed.')
  }

  /**
   * Drops the stash `sha` by where it sits, which is all `git stash drop` takes. A terminal can stash in another
   * worktree at any moment, so the place is checked to still hold `sha` straight before dropping.
   */
  async dropStash(root: string, sha: string): Promise<void> {
    for (let tries = 0; tries < 3; tries++) {
      const at = await this.#stashAt(root, sha)
      if ((await this.#git(root, ['rev-parse', '--verify', '--quiet', at], { ok: null })).stdout.trim() !== sha) continue
      await this.#git(root, ['stash', 'drop', '-q', at])
      return
    }
    throw new GitFailure('worktree_busy')
  }

  /** A stash's changes against the commit it was made on, then the untracked files it saved. */
  async stashDetail(root: string, sha: string): Promise<CommitDetail> {
    await this.#stashAt(root, sha)
    const detail = await this.commitDetail(root, sha)
    if (detail.parents.length < 3) return detail
    const untracked = (await this.#changed(root, `${sha}^3`)).map((file): CommitFileChange => ({ ...file, status: 'untracked' }))
    return { ...detail, files: [...detail.files, ...untracked] }
  }

  /** One file's diff in a stash, read from the untracked files it saved when it's one of them. */
  async stashDiff(root: string, sha: string, path: string, from?: string): Promise<string> {
    await this.#stashAt(root, sha)
    const untracked = `${sha}^3`
    const safe = safePath(root, path)
    if ((await this.#git(root, ['cat-file', '-e', `${untracked}:${safe}`], { ok: null })).code !== 0) return this.commitDiff(root, sha, path, from)
    return (await this.#git(root, [...KEEP_BLANK_CONTEXT, ...SHOW, ...FIXED_FLAGS, untracked, '--', ...literal([safe])])).stdout
  }

  /** Where the stash `sha` sits in the list right now, as `stash@{n}`, refusing with `stash_gone` once it's left the list. */
  async #stashAt(root: string, sha: string): Promise<string> {
    const found = (await this.stashes(root)).find((stash) => stash.sha === sha)
    if (!found) throw new GitFailure('stash_gone')
    return `stash@{${found.index}}`
  }

  async #stashRef(root: string): Promise<string | null> {
    return (await this.#git(root, ['rev-parse', '--verify', '--quiet', 'refs/stash'], { ok: null })).stdout.trim() || null
  }

  /**
   * What `git switch` takes to check out `request.branch`: the local branch, a new one tracking `remote`'s copy when
   * it names a remote, or a new one from `create.base` or HEAD. Refuses a name a shell could misread or git won't
   * take, a remote, branch or base that isn't there, and a new branch whose name is taken.
   */
  async switchArgs(root: string, request: Pick<SwitchRequest, 'branch' | 'remote' | 'create'>): Promise<string[]> {
    const { branch, remote, create } = request
    await this.#refuseBadName(root, branch)
    if (remote != null && !(await this.#hasRemote(root, remote))) throw badRequest('bad_branch', `There’s no remote named ${remote}.`)
    const local = await this.#exists(root, `refs/heads/${branch}`)
    if (create || remote != null) {
      if (local) throw new GitFailure('branch_exists', '', false, { branch, tracks: (await this.#tracked(root, branch)) ?? undefined })
    } else if (!local) {
      throw badRequest('bad_branch', `There’s no ${branch} branch.`)
    }
    if (remote != null) {
      if (!(await this.#exists(root, `refs/remotes/${remote}/${branch}`))) throw badRequest('bad_branch', `${remote} has no ${branch} branch.`)
      return ['-c', branch, '--track', `${remote}/${branch}`]
    }
    if (!create) return [branch]
    if (create.base == null) return ['-c', branch]
    await this.#refuseBadName(root, create.base, false)
    if (!(await this.#exists(root, `${create.base}^{commit}`))) throw badRequest('bad_branch', `There’s no ${create.base} to start from.`)
    return ['-c', branch, create.base]
  }

  /**
   * Runs `git switch` with what `switchArgs` gave. Changes it would overwrite refuse it with `switch_dirty`, and a
   * branch checked out in another worktree with `branch_in_use`, naming that worktree's path.
   */
  async switch(root: string, args: string[]): Promise<void> {
    await this.#refuseOperation(root)
    await this.#refuseConflicts(root)
    const result = await this.#git(root, ['switch', '-q', ...args], { ok: null, slow: true })
    if (result.code === 0) return
    const inUse = /already (?:used by worktree|checked out) at '([^']+)'/.exec(result.stderr)
    if (inUse) throw new GitFailure('branch_in_use', result.stderr, false, { path: inUse[1] })
    if (/would be overwritten by checkout|untracked working tree files would be (overwritten|removed)/i.test(result.stderr)) throw new GitFailure('switch_dirty', result.stderr)
    const taken = /a branch named '([^']*)' already exists/.exec(result.stderr)
    if (taken) throw new GitFailure('branch_exists', result.stderr, false, { branch: taken[1] })
    throw new GitFailure(failureCode(result.stderr, false), result.stderr.trim() || 'git switch failed.')
  }

  /** The remote-tracking branch local `branch` tracks, or null when it tracks none. */
  async #tracked(root: string, branch: string): Promise<string | null> {
    const out = await this.#git(root, ['for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch}`], { ok: null })
    return out.stdout.trim() || null
  }

  /** Refuses with `bad_branch` a name a shell could misread, git could read as an option, or git won't take as a branch's. */
  async #refuseBadName(root: string, name: string, branch = true): Promise<void> {
    const valid = isSafeBranchName(name) && !name.startsWith('-') && (!branch || (await this.#git(root, ['check-ref-format', '--branch', name], { ok: null })).code === 0)
    if (!valid) throw badRequest('bad_branch', `“${name}” isn’t a valid branch name.`)
  }

  /** The commits `head` has that `ref` doesn't. */
  async #notOn(root: string, head: string, ref: string): Promise<Set<string>> {
    return new Set((await this.#git(root, ['rev-list', head, '--not', ref])).stdout.split('\n').filter(Boolean))
  }

  /** The full SHA of the commit `sha` names, refusing anything that isn't a commit's SHA. */
  async #commit(root: string, sha: string): Promise<string> {
    if (!SHA.test(sha)) throw badRequest('bad_sha', "That isn't a commit SHA.")
    const result = await this.#git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { ok: null })
    if (result.code !== 0) throw new HttpError(404, 'unknown_commit', 'This worktree has no such commit.')
    return result.stdout.trim()
  }

  /** Commits what's staged, or everything when `all`. An amend may have nothing staged, which rewords the last commit. */
  async commit(root: string, message: string, all: boolean, amend = false): Promise<string> {
    const text = message.trim()
    if (!text) throw badRequest('message_required', 'A commit needs a message.')
    if (all) await this.#git(root, ['add', '-A'])
    const nothingStaged = (await this.#git(root, ['diff', '--cached', '--quiet'], { ok: [0, 1] })).code === 0
    if (nothingStaged && !amend) throw conflict('nothing_staged', 'Nothing is staged to commit.')
    // Hooks run, and can take as long as a remote does.
    const result = await this.#git(root, ['commit', '-q', ...(amend ? ['--amend'] : []), '-m', text], { ok: null, slow: true })
    if (result.code !== 0) throw conflict('commit_failed', (result.stderr || result.stdout).trim() || 'git commit failed.')
    return (await this.#git(root, ['rev-parse', 'HEAD'])).stdout.trim()
  }

  /** Brings the branches of each of `remotes` the repo has up to date, refusing when it has none of them. */
  async fetch(root: string, remotes: string[]): Promise<void> {
    const known = []
    for (const remote of new Set(remotes)) if (await this.#hasRemote(root, remote)) known.push(remote)
    if (!known.length) throw new GitFailure('no_remote')
    await this.#git(root, ['fetch', '--quiet', '--multiple', ...known], { network: true })
  }

  /** Brings every remote's branches up to date, dropping the ones a remote no longer has. */
  async fetchAll(root: string): Promise<void> {
    if (!(await this.#git(root, ['remote'])).stdout.trim()) throw new GitFailure('no_remote')
    await this.#git(root, ['fetch', '--quiet', '--all', '--prune'], { network: true })
  }

  /**
   * Fetches, then fast-forwards the branch to `remote`'s copy of it, where a push sends it, whatever it tracks.
   * `rebase` replays the branch's own commits on top of that copy instead, stopping at the first conflict.
   */
  async pull(root: string, options: { remote: string; rebase?: boolean }): Promise<void> {
    const { remote, rebase = false } = options
    await this.#refuseOperation(root)
    const branch = await this.branch(root)
    if (!branch) throw new GitFailure('git_failed', 'HEAD is detached, so there is no branch to pull into.')
    if (rebase) await this.#refuseDirty(root, 'pull')
    await this.fetch(root, [remote])
    const theirs = `refs/remotes/${remote}/${branch}`
    if (!(await this.#exists(root, theirs))) throw new GitFailure('no_upstream', '', false, { remote })
    if (rebase) return this.#rebase(root, theirs)
    await this.#git(root, ['merge', '--ff-only', '--quiet', theirs]).catch((error: unknown) => {
      if (error instanceof GitFailure && error.code === 'pull_not_fast_forward') throw new GitFailure(error.code, error.stderr, false, { remote })
      throw error
    })
  }

  /** Rebases onto `remote`'s copy of `base` after fetching it, or onto the local one when there's no such remote, stopping at the first conflict. */
  async rebaseOn(root: string, base: string, remote: string): Promise<void> {
    await this.#refuseOperation(root)
    await this.#refuseDirty(root, 'rebase')
    await this.#rebase(root, await this.#fetchedBase(root, base, remote, 'rebase onto'))
  }

  /**
   * Merges `remote`'s copy of `base` in after fetching it, or the local one when there's no such remote, with git's own
   * message. Stopping at a conflict isn't a failure: the merge waits in progress to be continued or aborted.
   */
  async mergeIn(root: string, base: string, remote: string): Promise<void> {
    await this.#refuseOperation(root)
    await this.#refuseDirty(root, 'merge')
    const theirs = await this.#fetchedBase(root, base, remote, 'merge')
    const result = await this.#git(root, [...ZDIFF3, 'merge', '--no-edit', '--quiet', theirs], { ok: null, slow: true })
    if (result.code === 0 || (await this.operation(root))) return
    throw new GitFailure(failureCode(result.stderr, false), result.stderr.trim() || 'git merge failed.')
  }

  /** `remote`'s copy of `base` once fetched, as git's short name for it, or the local branch when there's no such remote. */
  async #fetchedBase(root: string, base: string, remote: string, verb: string): Promise<string> {
    const fetched = await this.#hasRemote(root, remote)
    if (fetched) await this.fetch(root, [remote])
    if (fetched && (await this.#exists(root, `refs/remotes/${remote}/${base}`))) return `${remote}/${base}`
    if (!(await this.#exists(root, `refs/heads/${base}`))) throw new GitFailure('git_failed', `There's no ${base} branch to ${verb}.`)
    return base
  }

  /** The operation stopped partway in the worktree, read from its git dir. */
  async operation(root: string): Promise<GitOperation | null> {
    return (await operationIn(await this.#gitDir(root))).operation
  }

  async #gitDir(root: string): Promise<string> {
    return (await this.#git(root, ['rev-parse', '--absolute-git-dir'])).stdout.trim()
  }

  /**
   * Carries on with the operation in progress once nothing is conflicted. A rebase, cherry-pick or revert may stop again
   * at a later commit's conflict, or refuse a commit the resolution left empty, which Skip moves past.
   */
  async continue(root: string): Promise<void> {
    const operation = await this.operation(root)
    if (!operation) throw new GitFailure('no_operation')
    if (await this.#conflicted(root)) throw new GitFailure('rebase_conflict')
    const result = await this.#git(root, [operation, '--continue'], { ok: null, slow: true })
    if (result.code === 0 || ((await this.operation(root)) && (await this.#conflicted(root)))) return
    const output = `${result.stderr}\n${result.stdout}`
    if (SKIPPABLE.has(operation) && EMPTY_COMMIT.test(output)) throw new GitFailure('rebase_empty', output.trim())
    throw new GitFailure('git_failed', result.stderr.trim() || result.stdout.trim() || `git ${operation} --continue failed.`)
  }

  /** Drops the commit the rebase, cherry-pick or revert in progress stopped at, and carries on with the rest. */
  async skip(root: string): Promise<void> {
    const operation = await this.operation(root)
    if (!operation || !SKIPPABLE.has(operation)) throw new GitFailure('no_operation')
    const result = await this.#git(root, [operation, '--skip'], { ok: null, slow: true })
    if (result.code === 0 || ((await this.operation(root)) && (await this.#conflicted(root)))) return
    throw new GitFailure('git_failed', result.stderr.trim() || result.stdout.trim() || `git ${operation} --skip failed.`)
  }

  /** Abandons the operation in progress, putting the branch back where it started. */
  async abort(root: string): Promise<void> {
    const operation = await this.operation(root)
    if (!operation) throw new GitFailure('no_operation')
    await this.#git(root, [operation, '--abort'], { slow: true })
  }

  /** The conflicted files, what each side did to them and how many marker blocks they have left, and what git's two sides are. */
  async conflicts(root: string): Promise<Conflicts> {
    const [entries, { operation, sides }] = await Promise.all([this.#unmerged(root), this.#sides(root)])
    const files = await Promise.all(entries.map(async (entry): Promise<ConflictFile> => {
      if (entry.link) return { path: entry.path, kind: entry.kind, binary: false, link: true, markers: 0, line: null }
      const binary = await this.#binary(root, entry)
      const { count, line } = binary ? { count: 0, line: null } : await markersIn(join(root, entry.path))
      return { path: entry.path, kind: entry.kind, binary, markers: count, line }
    }))
    return { operation, sides, files, stash: operation ? null : await this.#conflictedStash(root, entries) }
  }

  /** The stash still in the list whose copy of a conflicted file is theirs, as applying or popping a stash leaves it. */
  async #conflictedStash(root: string, entries: Unmerged[]): Promise<string | null> {
    const entry = entries.find((candidate) => candidate.theirs)
    if (!entry) return null
    for (const stash of await this.stashes(root)) {
      const blob = (await this.#git(root, ['rev-parse', '--verify', '--quiet', `${stash.sha}:${entry.path}`], { ok: null })).stdout.trim()
      if (blob === entry.theirs) return stash.sha
    }
    return null
  }

  /** Resolves the conflicted file at `path` whole with git's `side` of it, or deletes it when that side has none. */
  async take(root: string, path: string, side: keyof ConflictSides): Promise<void> {
    const entry = await this.#conflict(root, path)
    const target = literal([entry.path])
    if (!entry[side]) return void (await this.#git(root, ['rm', '-q', '--', ...target]))
    await this.#git(root, ['checkout', `--${side}`, '--', ...target])
    await this.#git(root, ['add', '--', ...target])
  }

  /**
   * Writes the conflicted file at `path` back as the conflict first left it, from the index's copies, with markers
   * named for each side and the base between them. A side with no copy leaves nothing to merge.
   */
  async restart(root: string, path: string): Promise<void> {
    const entry = await this.#conflict(root, path)
    if (!entry.ours || !entry.theirs) throw new GitFailure('no_stage')
    if (entry.link) throw badRequest('whole_file_only', 'A symlink can only be resolved by keeping one side.')
    if (await this.#binary(root, entry)) throw badRequest('whole_file_only', 'A binary file can only be resolved by keeping one side.')
    const base = entry.base ?? (await this.#git(root, ['hash-object', '-w', '--stdin'], { input: '' })).stdout.trim()
    const { sides } = await this.#sides(root)
    const labels = ['-L', sides.ours.label, '-L', 'base', '-L', sides.theirs.label]
    // Exits with how many conflicts it wrote, up to 127, and higher on an error.
    const merged = await this.#bytes(root, ['merge-file', '-p', '--zdiff3', ...labels, '--object-id', entry.ours, base, entry.theirs], { ok: null })
    if (merged.code > 127) throw new GitFailure('git_failed', merged.stderr.trim() || 'git merge-file failed.')
    await writeFile(join(root, entry.path), merged.stdout)
  }

  async #conflict(root: string, path: string): Promise<Unmerged> {
    const safe = safePath(root, path)
    const entry = (await this.#unmerged(root)).find((candidate) => candidate.path === safe)
    if (!entry) throw new GitFailure('not_conflicted')
    return entry
  }

  async #unmerged(root: string): Promise<Unmerged[]> {
    return parseUnmerged((await this.#git(root, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=no'])).stdout)
  }

  /** Whether any copy of the conflicted file has a NUL in its first 8000 bytes, which is how git tells a binary file. */
  async #binary(root: string, entry: Unmerged): Promise<boolean> {
    for (const blob of [entry.ours, entry.theirs, entry.base]) {
      if (blob && (await this.#bytes(root, ['cat-file', 'blob', blob])).stdout.subarray(0, 8000).includes(0)) return true
    }
    return false
  }

  /** The operation stopped in the worktree, and git's two sides of its conflicts, each named for what it is. */
  async #sides(root: string): Promise<{ operation: GitOperation | null; sides: ConflictSides }> {
    const gitDir = await this.#gitDir(root)
    const { operation, branch: rebasing } = await operationIn(gitDir)
    const [branch, head] = await Promise.all([this.branch(root), this.#named(root, 'HEAD')])
    const facts: ConflictFacts = { operation, branch: rebasing ?? branch, head: head?.sha ?? null }
    if (operation === 'rebase') {
      const onto = (await readFirst([join(gitDir, 'rebase-merge', 'onto'), join(gitDir, 'rebase-apply', 'onto')]))?.trim()
      facts.onto = onto ? { sha: onto, name: await this.#refAt(root, onto) } : null
      facts.other = await this.#named(root, 'REBASE_HEAD')
      if (onto && facts.head) facts.replayed = Number((await this.#git(root, ['rev-list', '--count', `${onto}..${facts.head}`], { ok: null })).stdout.trim()) || 0
    } else if (operation === 'merge') {
      const merged = await this.#named(root, 'MERGE_HEAD')
      const message = (await readFirst([join(gitDir, 'MERGE_MSG')])) ?? ''
      facts.other = merged && { sha: merged.sha, name: mergedBranch(message) ?? (await this.#refAt(root, merged.sha)) }
    } else if (operation) {
      facts.other = await this.#named(root, operation === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD')
    }
    return { operation, sides: conflictSides(facts) }
  }

  /** The commit `ref` names, with its subject, or null when there's no such ref. */
  async #named(root: string, ref: string): Promise<NamedCommit | null> {
    const out = (await this.#git(root, ['log', '-1', '--no-show-signature', '--format=%H%x1f%s', ref, '--'], { ok: null })).stdout.trim()
    if (!out) return null
    const [sha = '', subject = ''] = out.split('\x1f')
    return { sha, subject }
  }

  /** The short name of a branch pointing at `sha`, a remote one first, or null when none does. */
  async #refAt(root: string, sha: string): Promise<string | null> {
    const out = (await this.#git(root, ['for-each-ref', `--points-at=${sha}`, '--format=%(refname)', 'refs/remotes', 'refs/heads'], { ok: null })).stdout
    const refs = out.split('\n').filter((ref) => ref && !ref.endsWith('/HEAD'))
    const ref = refs.find((name) => name.startsWith('refs/remotes/')) ?? refs[0]
    return ref ? ref.replace(/^refs\/(remotes|heads)\//, '') : null
  }

  /** Rebases onto `onto`. Stopping at a conflict isn't a failure: the rebase waits in progress to be continued or aborted. */
  async #rebase(root: string, onto: string): Promise<void> {
    const result = await this.#git(root, [...ZDIFF3, 'rebase', onto], { ok: null, slow: true })
    if (result.code === 0 || (await this.operation(root))) return
    throw new GitFailure(failureCode(result.stderr, false), result.stderr.trim() || 'git rebase failed.')
  }

  async #refuseOperation(root: string): Promise<void> {
    const operation = await this.operation(root)
    if (operation) throw new GitFailure('operation_in_progress', '', false, { operation })
  }

  async #refuseDirty(root: string, next: NonNullable<GitFailureDetail['next']>): Promise<void> {
    if ((await this.#git(root, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()) throw new GitFailure('rebase_dirty', '', false, { next })
  }

  /** Refuses while files are conflicted outside an operation, as a stash that conflicted leaves them. */
  async #refuseConflicts(root: string): Promise<void> {
    if (await this.#conflicted(root)) throw new GitFailure('conflicts_unresolved')
  }

  async #conflicted(root: string): Promise<number> {
    return (await this.#git(root, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean).length
  }

  async #exists(root: string, ref: string): Promise<boolean> {
    return (await this.#git(root, ['rev-parse', '--verify', '--quiet', ref], { ok: null })).code === 0
  }

  /** The checked-out branch, or null when HEAD is detached. */
  async branch(root: string): Promise<string | null> {
    return (await this.#git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { ok: null })).stdout.trim() || null
  }

  /**
   * Each tracked file's patch, keyed by its path: what's staged, or the working tree's changes. A rename's old path is
   * diffed with it, so it reads as a rename. Untracked files have none.
   */
  async patches(root: string, files: readonly CommitFile[], staged: boolean): Promise<Map<string, string>> {
    const tracked = files.filter((file) => !file.untracked).flatMap((file) => (file.from == null ? [file.path] : [file.path, file.from]))
    if (!tracked.length) return new Map()
    return splitPatch((await this.#git(root, ['-c', 'core.quotePath=false', 'diff', ...(staged ? ['--cached'] : []), '-M', '--no-color', '--', ...literal(safePaths(root, tracked))])).stdout)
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
    return (await this.#git(root, ['ls-files', '--error-unmatch', '--', ...literal([path])], { ok: null })).code !== 0
  }

  /**
   * Whether applying a patch to the file would rewrite the endings of lines it doesn't touch: git converts the file's
   * line endings on the way in and out, and the file mixes them, so writing it back evens them out.
   */
  async #rewritesEndings(root: string, path: string): Promise<boolean> {
    const bytes = await readFile(join(root, path), 'latin1')
    if (!bytes.includes('\r\n') || !/(^|[^\r])\n/.test(bytes)) return false
    const [filtered, raw] = await Promise.all([
      this.#git(root, ['hash-object', '--', path]),
      this.#git(root, ['hash-object', '--no-filters', '--', path]),
    ])
    return filtered.stdout !== raw.stdout
  }

  async #hasHead(root: string): Promise<boolean> {
    return (await this.#git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { ok: null })).code === 0
  }

  async #hasRemote(root: string, remote: string): Promise<boolean> {
    return (await this.#git(root, ['remote'])).stdout.split('\n').includes(remote)
  }

  /** Runs git, failing with a `GitFailure` on a timeout or an exit code outside `ok`. */
  async #git(root: string, args: string[], options: GitOptions = {}) {
    return this.#checked(args, options, await exec('git', options.network ? [...NO_EXT_TRANSPORT, ...args] : args, { cwd: root, env: this.#env, timeoutMs: this.#timeoutOf(options), input: options.input }))
  }

  /** Runs git like `#git`, keeping its output as bytes. */
  async #bytes(root: string, args: string[], options: GitOptions = {}) {
    return this.#checked(args, options, await exec('git', args, { cwd: root, env: this.#env, timeoutMs: this.#timeoutOf(options), input: options.input, raw: true }))
  }

  #timeoutOf({ network = false, slow = false }: GitOptions): number {
    return network || slow ? this.#timeouts.networkMs : this.#timeouts.localMs
  }

  #checked<T extends { code: number; stderr: string; timedOut: boolean }>(args: string[], { ok = [0], network = false }: GitOptions, result: T): T {
    if (result.timedOut) throw new GitFailure('timeout', result.stderr, network)
    if (ok && !ok.includes(result.code)) throw new GitFailure(failureCode(result.stderr, network), result.stderr.trim() || `git ${args[0]} failed.`, network)
    return result
  }
}

/** An unmerged file: its kind, the blobs of its base, ours and theirs, null where a side has none, and whether any side is a symlink. */
type Unmerged = { path: string; kind: ConflictKind; base: string | null; ours: string | null; theirs: string | null; link: boolean }

const SYMLINK_MODE = '120000'

/** The unmerged entries of `status --porcelain=v2 -z`. */
function parseUnmerged(out: string): Unmerged[] {
  const entries = out.split('\0')
  const unmerged: Unmerged[] = []
  const blob = (sha = '') => (/^0*$/.test(sha) ? null : sha)
  for (let i = 0; i < entries.length; i++) {
    const fields = entries[i]!.split(' ')
    // A rename's old path follows it as an entry of its own.
    if (fields[0] === '2') i++
    const kind = fields[0] === 'u' ? conflictKind(fields[1] ?? '') : null
    const link = fields.slice(3, 6).includes(SYMLINK_MODE)
    if (kind) unmerged.push({ path: fields.slice(10).join(' '), kind, base: blob(fields[7]), ours: blob(fields[8]), theirs: blob(fields[9]), link })
  }
  return unmerged
}

/** How many conflict blocks the file at `path` has, none when it's gone, binary or a symlink. */
async function markersIn(path: string): Promise<{ count: number; line: number | null }> {
  if ((await lstat(path).catch(() => null))?.isSymbolicLink()) return { count: 0, line: null }
  const bytes = await readFile(path).catch(() => null)
  return !bytes || bytes.subarray(0, 8000).includes(0) ? { count: 0, line: null } : conflictMarkers(bytes.toString('utf8'))
}

/** The branch a merge's message names: `Merge branch 'x'` or `Merge remote-tracking branch 'origin/x'`. */
function mergedBranch(message: string): string | null {
  return /^Merge (?:remote-tracking )?branch '([^']+)'/.exec(message)?.[1] ?? null
}

/** The text of the first of `paths` that can be read, or null when none can. */
async function readFirst(paths: string[]): Promise<string | null> {
  for (const path of paths) {
    const text = await readFile(path, 'utf8').catch(() => null)
    if (text != null) return text
  }
  return null
}

/** What git says when another git process holds the index. */
const INDEX_LOCKED = /Unable to create '[^']*index\.lock': File exists/

/** The diff's text and digest, and whether its lines can be staged one by one. */
function fileDiff(bytes: Buffer, stagedRename: boolean): FileDiff {
  const digest = createHash('sha256').update(bytes).digest('hex')
  let diff: string
  try {
    diff = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { diff: bytes.toString(), digest, lineControls: false }
  }
  const changes = diffLines(diff).some(isChange)
  const wholeFile = stagedRename || /^(deleted file mode |rename from |copy from |diff --cc |Binary files |GIT binary patch)/m.test(diff)
  return { diff, digest, lineControls: changes && !wholeFile }
}

/** What git says when another git process is writing the stash list. */
const STASH_LOCKED = /cannot lock ref 'refs\/stash'/

function failureCode(stderr: string, network: boolean): GitFailureCode {
  if (INDEX_LOCKED.test(stderr) || STASH_LOCKED.test(stderr)) return 'worktree_busy'
  if (/Not possible to fast-forward|Diverging branches can't be fast-forwarded/i.test(stderr)) return 'pull_not_fast_forward'
  if (/would be overwritten by merge|untracked working tree files would be (overwritten|removed)/i.test(stderr)) return 'pull_conflict'
  return (network && remoteFailure(stderr)) || 'git_failed'
}

/** The files a commit changed, from its `--name-status -z` and `--numstat -z` output. Each starts off disk. */
function commitFiles(names: string, numstat: string): CommitFileChange[] {
  const counts = new Map<string, { additions: number; deletions: number }>()
  const counted = numstat.split('\0')
  for (let i = 0; i < counted.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(counted[i]!)
    if (!match) continue
    // A rename leaves the path empty and puts its old and new paths in the next two fields.
    const path = match[3] || counted[(i += 2)]!
    counts.set(path, { additions: Number(match[1]) || 0, deletions: Number(match[2]) || 0 })
  }
  const files: CommitFileChange[] = []
  const fields = names.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const status = CODES[fields[i]![0] ?? '']
    if (!status || status === 'untracked' || status === 'conflicted') continue
    const from = status === 'renamed' ? fields[++i] : undefined
    const path = fields[++i]!
    files.push({ path, ...(from == null ? {} : { from }), status, additions: 0, deletions: 0, ...counts.get(path), onDisk: false })
  }
  return files
}

/** The branch and message in a stash's subject: `On <branch>: <message>`, or `WIP on <branch>: <sha> <subject>` when it has no message. */
function stashSubject(subject: string): { branch: string | null; message: string } {
  const match = /^(?:WIP on|On) ([^:]*): (.*)$/s.exec(subject)
  if (!match) return { branch: null, message: subject }
  return { branch: match[1] === '(no branch)' ? null : match[1]!, message: match[2]! }
}

/** A `%D` decoration as full ref names, local branches first, then remotes', then tags. No remote's HEAD is named. */
function decorations(text: string): string[] {
  const refs = text.split(', ').map((ref) => ref.replace(/^tag: /, '')).filter((ref) => ref.startsWith('refs/') && !/^refs\/remotes\/[^/]+\/HEAD$/.test(ref))
  const rank = (ref: string) => (ref.startsWith('refs/heads/') ? 0 : ref.startsWith('refs/remotes/') ? 1 : 2)
  return refs.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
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

/** Pathspecs that match `paths` exactly, so `app/[slug]/page.tsx` or `*.ts` never matches other files. */
function literal(paths: string[]): string[] {
  return paths.map((path) => `:(literal)${path}`)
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
