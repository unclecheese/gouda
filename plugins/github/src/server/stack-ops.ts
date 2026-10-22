// Changing a `gh stack` stack from Gouda: committing to a branch lower on it, pushing it, and syncing it with its
// remote. `gh stack` won't rebase a branch another worktree has checked out, so while it runs the stack's branches are
// let go of everywhere else, then checked out again.
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { isLive, type Worktree } from '@gouda/protocol/domain.ts'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import { exec } from '@gouda/server/exec.ts'
import { badRequest, conflict, HttpError } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { failing } from '@gouda/plugin-changes/server/failures.ts'
import { GitChanges } from '@gouda/plugin-changes/server/git-changes.ts'
import type { WorktreeBusy } from '@gouda/plugin-changes/server/guards.ts'
import type { PrStack, StackDone, StackSynced } from '../contract.ts'

/** Runs `gh stack` with `args` in `cwd`: how it exited, and what it printed. */
export type GhStack = (cwd: string, args: string[]) => Promise<{ code: number; output: string }>

const GH_STACK_TIMEOUT_MS = 10 * 60_000
const STACK_FILE = 'gh-stack'
/** How `gh stack rebase` and `gh stack sync` exit when a branch conflicts with the one below it. */
const CONFLICT_EXIT = 3

/** `gh stack` as the user has it, never stopping to ask anything. */
export function ghStack(env: NodeJS.ProcessEnv): GhStack {
  const childEnv = { ...scrubbedEnv(env), GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' }
  return async (cwd, args) => {
    const result = await exec('gh', ['stack', ...args], { cwd, env: childEnv, timeoutMs: GH_STACK_TIMEOUT_MS, input: '' })
    return { code: result.code, output: `${result.stdout}\n${result.stderr}`.trim() }
  }
}

/** What `gh stack` said went wrong: its ✗ lines, or else its last line. */
export function failureOf(output: string): string {
  if (/ENOENT|unknown command "stack"/.test(output)) return 'Gouda runs gh stack for this. Install it with gh extension install github/gh-stack.'
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean)
  const marked = lines.filter((line) => /^(✗|error|fatal)/i.test(line)).map((line) => line.replace(/^✗\s*/, ''))
  return (marked.length ? marked : lines.slice(-1)).join(' ') || 'gh stack failed.'
}

const canonical = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** A checkout of one of the stack's branches, in a worktree other than the one the action runs in. */
type Holder = { path: string; branch: string; name: string; worktreeId: string | null }

type StackOpsDeps = Pick<ServiceContext, 'env' | 'git' | 'projects' | 'worktrees' | 'gitStatus' | 'events'> & {
  stacks(projectId: string): PrStack[]
  run: GhStack
  busy(): WorktreeBusy[]
  /** Reads the stack file again, once an action has changed it. */
  reread(): Promise<void>
}

export class StackOps {
  readonly #deps: StackOpsDeps
  readonly #changes: GitChanges
  readonly #env: NodeJS.ProcessEnv
  readonly #running = new Set<string>()
  /** Merges already synced for, by project and pull request, so one that fails isn't tried again and again. */
  readonly #synced = new Set<string>()
  #watching: Promise<void> | null = null

  constructor(deps: StackOpsDeps) {
    this.#deps = deps
    this.#changes = new GitChanges(deps.env)
    this.#env = { ...scrubbedEnv(deps.env), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
  }

  /**
   * Commits what's staged, or with `all` everything, to `member`, lower on the worktree's stack than its own branch,
   * then restacks the branches above it. The change has to apply to `member` as it is, so one that builds on a branch
   * higher up is refused. The commit is written without a checkout, so commit hooks don't run.
   */
  async commit(worktreeId: string, request: Record<string, unknown>): Promise<StackDone> {
    const { worktree, stack } = this.#place(worktreeId)
    const open = stack.members.filter((member) => !member.merged).map((member) => member.branch)
    const member = typeof request.member === 'string' ? request.member : ''
    const message = typeof request.message === 'string' ? request.message.trim() : ''
    if (!message) throw badRequest('message_required', 'A commit needs a message.')
    if (!open.includes(member) || open.indexOf(member) >= open.indexOf(worktree.branch)) {
      throw badRequest('bad_member', `${member || 'That'} isn’t a branch below ${worktree.branch} on its stack.`)
    }
    return this.#hold(worktree, async () => {
      const patch = await this.#patch(worktree.path, request.all === true)
      const heads = await this.#heads(worktree.path, stack)
      const commit = await this.#commitOnto(worktree.path, member, patch, message)
      return this.#letGo(worktree, stack, async () => {
        await this.#git(worktree.path, ['update-ref', `refs/heads/${member}`, commit, heads.get(member)!])
        const rebased = await this.#deps.run(worktree.path, ['rebase', '--no-trunk'])
        if (rebased.code === 0) return `Committed to ${member}, and restacked the branches above it.`
        await this.#deps.run(worktree.path, ['rebase', '--abort'])
        await this.#restore(worktree.path, heads)
        const why = rebased.code === CONFLICT_EXIT ? `It conflicts with a branch above ${member}` : failureOf(rebased.output)
        throw conflict('stack_failed', `${why.replace(/\.$/, '')}, so nothing was committed.`)
      })
    })
  }

  /** Pushes each of the stack's open branches to the worktree's push remote. */
  async push(worktreeId: string): Promise<StackDone> {
    const { worktree, stack } = this.#place(worktreeId)
    const remote = await this.#deps.git.pushRemote(worktree.path)
    return this.#hold(worktree, async () => {
      const pushed = await this.#deps.run(worktree.path, ['push', '--remote', remote])
      this.#refresh(worktree, await this.#holders(worktree, stack))
      if (pushed.code !== 0) throw conflict('stack_failed', failureOf(pushed.output))
      return { message: 'Pushed the stack.', warning: null }
    })
  }

  /** Brings the stack's trunk up to date, rebases its branches onto it, leaving out the merged ones, and pushes them. */
  async sync(worktreeId: string): Promise<StackDone> {
    const { worktree, stack } = this.#place(worktreeId)
    const remote = await this.#deps.git.pushRemote(worktree.path)
    return this.#hold(worktree, () => this.#letGo(worktree, stack, async () => {
      const synced = await this.#deps.run(worktree.path, ['sync', '--remote', remote])
      if (synced.code === 0) return 'Synced the stack.'
      if (synced.code === CONFLICT_EXIT) throw conflict('stack_failed', 'A branch conflicts with the one below it, so nothing changed. Run gh stack rebase in a terminal to resolve it.')
      throw conflict('stack_failed', failureOf(synced.output))
    }))
  }

  /**
   * Syncs each stack whose lowest open pull request has merged, once per merge, from the worktree highest up it, and
   * says how it went on `github:stack-synced`. A stack something is working in waits for the next look.
   */
  syncMerged(merged: (repo: string, number: number) => Promise<boolean>): Promise<void> {
    this.#watching ??= this.#syncMerged(merged).finally(() => (this.#watching = null))
    return this.#watching
  }

  /** Waits for a sync of merged stacks that's running. */
  async drain(): Promise<void> {
    await this.#watching
  }

  async #syncMerged(merged: (repo: string, number: number) => Promise<boolean>): Promise<void> {
    for (const project of this.#deps.projects.list()) {
      if (!project.githubRepo) continue
      const worktrees = this.#deps.worktrees.list(project.id).filter(isLive)
      for (const stack of this.#deps.stacks(project.id)) {
        const open = stack.members.filter((member) => !member.merged).map((member) => member.branch)
        const bottom = stack.members.find((member) => !member.merged)
        const home = worktrees.filter((w) => open.includes(w.branch)).sort((a, b) => open.indexOf(b.branch) - open.indexOf(a.branch))[0]
        const key = `${project.id}#${bottom?.pr}`
        if (bottom?.pr == null || !home || this.#synced.has(key)) continue
        if (!(await merged(project.githubRepo, bottom.pr).catch(() => false))) continue
        let synced: StackSynced
        try {
          const done = await this.sync(home.id)
          synced = { projectId: project.id, worktreeId: home.id, pr: bottom.pr, ok: true, message: `#${bottom.pr} merged, so Gouda synced its stack.${done.warning ? ` ${done.warning}` : ''}` }
        } catch (error) {
          if (error instanceof HttpError && error.code === 'worktree_busy') continue
          synced = { projectId: project.id, worktreeId: home.id, pr: bottom.pr, ok: false, message: `#${bottom.pr} merged, but syncing its stack failed: ${messageOf(error)}` }
        }
        this.#synced.add(key)
        this.#deps.events.publish('github:stack-synced', synced)
      }
    }
  }

  /** The live worktree and the stack its branch is an open member of. */
  #place(worktreeId: string): { worktree: Worktree; stack: PrStack } {
    const worktree = this.#deps.worktrees.get(worktreeId)
    if (!isLive(worktree)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
    const stack = this.#deps.stacks(worktree.projectId).find((s) => s.members.some((member) => !member.merged && member.branch === worktree.branch))
    if (!stack) throw conflict('not_stacked', `${worktree.branch} isn’t on a stack.`)
    return { worktree, stack }
  }

  /** Runs `work` as the project's one stack action, since an action changes branches every worktree can see. */
  async #hold<T>(worktree: Worktree, work: () => Promise<T>): Promise<T> {
    if (this.#running.has(worktree.projectId)) throw conflict('worktree_busy', 'Another stack action is running.')
    this.#running.add(worktree.projectId)
    try {
      return await this.#lend(worktree.path, work)
    } finally {
      this.#running.delete(worktree.projectId)
    }
  }

  /**
   * Runs `work` with the stack file in the worktree's own git folder too, which is where `gh stack` looks, though it
   * keeps the file in the folder every worktree shares. What it wrote goes back to the shared file after.
   */
  async #lend<T>(root: string, work: () => Promise<T>): Promise<T> {
    const [own, shared] = (await this.#git(root, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).trim().split('\n')
    const home = join(shared!, STACK_FILE)
    const text = own === shared ? null : await readFile(home, 'utf8').catch(() => null)
    if (text == null) return work()
    const lent = join(own!, STACK_FILE)
    await writeFile(lent, text)
    try {
      return await work()
    } finally {
      const after = await readFile(lent, 'utf8').catch(() => null)
      if (after && after !== text) await writeFile(home, after)
      await rm(lent, { force: true })
      await rm(`${lent}.lock`, { force: true })
    }
  }

  /**
   * Runs `work` with the stack's branches let go of in every other worktree and the worktree's own changes stashed,
   * then checks the branches out again and brings the changes back. Refuses when something is working in one of them,
   * or another one has changes, which letting go of its branch would leave on no branch.
   */
  async #letGo(worktree: Worktree, stack: PrStack, work: () => Promise<string>): Promise<StackDone> {
    const holders = await this.#holders(worktree, stack)
    this.#refuseBusy(worktree.id, null)
    for (const holder of holders) {
      if (holder.worktreeId) this.#refuseBusy(holder.worktreeId, holder.name)
      if (await this.#dirty(holder.path, false)) {
        throw conflict('stack_dirty', `${holder.name} has changes on ${holder.branch}. Commit or stash them first, since Gouda checks ${holder.branch} out there again after rebasing.`)
      }
    }
    const stash = (await this.#dirty(worktree.path, true)) ? await failing(this.#changes.stash(worktree.path, 'Gouda: set aside while the stack rebased')) : null
    if (stash) this.#deps.events.publish('changes:stashes', { projectId: worktree.projectId })
    const detached: Holder[] = []
    let outcome: { message: string } | { error: unknown }
    try {
      for (const holder of holders) {
        await this.#git(holder.path, ['checkout', '-q', '--detach'])
        detached.push(holder)
      }
      outcome = { message: await work() }
    } catch (error) {
      outcome = { error }
    }
    const warnings: string[] = []
    for (const holder of detached) {
      const back = await this.#exec(holder.path, ['checkout', '-q', holder.branch])
      if (back.code !== 0) warnings.push(`${holder.name} couldn’t check ${holder.branch} out again: ${back.stderr.trim()}`)
    }
    if (stash) {
      const unstashed = await this.#unstash(worktree.path, stash)
      if (unstashed) warnings.push(unstashed)
      this.#deps.events.publish('changes:stashes', { projectId: worktree.projectId })
    }
    this.#refresh(worktree, holders)
    await this.#deps.reread()
    const warning = warnings.join(' ') || null
    if ('message' in outcome) return { message: outcome.message, warning }
    const { error } = outcome
    if (warning && error instanceof HttpError) throw new HttpError(error.status, error.code, `${error.message} ${warning}`, error.details)
    throw error
  }

  /** Brings stashed changes back, staged as they were where git can, and drops the stash. Says what it couldn't do, or null. */
  async #unstash(root: string, sha: string): Promise<string | null> {
    try {
      if ((await this.#exec(root, ['stash', 'apply', '--index', '-q', sha])).code === 0) {
        await failing(this.#changes.dropStash(root, sha))
        return null
      }
      if (await this.#dirty(root, true)) return 'Your other changes came back conflicted, and are still stashed.'
      const { conflicted } = await failing(this.#changes.applyStash(root, sha, true))
      return conflicted ? 'Your other changes came back conflicted, and are still stashed.' : null
    } catch (error) {
      return `Your other changes are still stashed: ${messageOf(error)}`
    }
  }

  #refuseBusy(worktreeId: string, name: string | null): void {
    for (const probe of this.#deps.busy()) {
      const reason = probe(worktreeId)
      if (reason) throw conflict('worktree_busy', name ? `${name}: ${reason}` : reason)
    }
  }

  /** Every other checkout of one of the stack's branches, merged ones too, which git won't let `gh stack` rebase. */
  async #holders(worktree: Worktree, stack: PrStack): Promise<Holder[]> {
    const branches = new Set(stack.members.map((member) => member.branch))
    const own = canonical(worktree.path)
    const known = new Map(this.#deps.worktrees.list(worktree.projectId).map((w) => [canonical(w.path), w]))
    const listed = await this.#git(worktree.path, ['worktree', 'list', '--porcelain'])
    return listed.split('\n\n').flatMap((block): Holder[] => {
      const lines = block.split('\n')
      const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length)
      const branch = lines.find((line) => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length)
      if (!path || !branch || !branches.has(branch) || lines.some((line) => line.startsWith('prunable'))) return []
      const at = canonical(path)
      if (at === own) return []
      const gouda = known.get(at)
      return [{ path: at, branch, name: gouda?.name ?? basename(at), worktreeId: gouda?.id ?? null }]
    })
  }

  /** Whether a checkout has changes, untracked files only counting with `untracked`. */
  async #dirty(path: string, untracked: boolean): Promise<boolean> {
    return (await this.#git(path, ['status', '--porcelain', ...(untracked ? [] : ['--untracked-files=no'])])).trim() !== ''
  }

  /** What's staged, or with `all` everything changed, untracked files too, as a patch against HEAD. */
  async #patch(root: string, all: boolean): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'gouda-stack-'))
    try {
      const index = join(dir, 'index')
      const own = (await this.#git(root, ['rev-parse', '--git-path', 'index'])).trim()
      // A copy of the worktree's index keeps what git knows of each file, so adding everything needn't read them all.
      await copyFile(isAbsolute(own) ? own : join(root, own), index)
      if (all) await this.#git(root, ['add', '-A'], { GIT_INDEX_FILE: index })
      const patch = await this.#exec(root, ['diff', '--cached', '--binary'], { GIT_INDEX_FILE: index })
      if (patch.code !== 0) throw conflict('stack_failed', patch.stderr.trim() || 'git diff failed.')
      if (!patch.stdout.length) throw conflict('nothing_staged', all ? 'Nothing has changed to commit.' : 'Nothing is staged to commit.')
      return patch.stdout
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /** A commit of `patch` on top of `branch`, written without checking it out. Refuses when the patch doesn't apply there. */
  async #commitOnto(root: string, branch: string, patch: Buffer, message: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'gouda-stack-'))
    try {
      const env = { GIT_INDEX_FILE: join(dir, 'index') }
      await this.#git(root, ['read-tree', `refs/heads/${branch}`], env)
      const applied = await this.#exec(root, ['apply', '--cached', '-'], env, patch)
      if (applied.code !== 0) throw conflict('stack_patch', `These changes don’t apply to ${branch} as it is: they build on a branch above it.`)
      const tree = (await this.#git(root, ['write-tree'], env)).trim()
      return (await this.#git(root, ['commit-tree', tree, '-p', `refs/heads/${branch}`, '-F', '-'], {}, message)).trim()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /** Where each of the stack's branches points. */
  async #heads(root: string, stack: PrStack): Promise<Map<string, string>> {
    const heads = new Map<string, string>()
    for (const { branch } of stack.members) {
      const sha = (await this.#exec(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).stdout.toString().trim()
      if (sha) heads.set(branch, sha)
    }
    return heads
  }

  /** Points each branch back where it was. */
  async #restore(root: string, heads: Map<string, string>): Promise<void> {
    for (const [branch, sha] of heads) await this.#exec(root, ['update-ref', `refs/heads/${branch}`, sha])
  }

  #refresh(worktree: Worktree, holders: Holder[]): void {
    for (const id of [worktree.id, ...holders.flatMap((holder) => (holder.worktreeId ? [holder.worktreeId] : []))]) {
      void this.#deps.gitStatus.refresh(this.#deps.worktrees.get(id), { force: true })
    }
  }

  async #git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, input?: string): Promise<string> {
    const result = await this.#exec(cwd, args, env, input)
    if (result.code !== 0) throw conflict('stack_failed', result.stderr.trim() || `git ${args[0]} failed.`)
    return result.stdout.toString()
  }

  #exec(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, input?: Buffer | string) {
    return exec('git', args, { cwd, env: { ...this.#env, ...env }, input, raw: true })
  }
}
