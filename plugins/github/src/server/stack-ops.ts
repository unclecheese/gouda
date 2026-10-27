// Changing a `gh stack` stack from Gouda: committing to a branch lower on it, pushing it, and syncing it with its
// remote. `gh stack` won't rebase a branch another worktree has checked out, so while it runs the stack's branches are
// let go of everywhere else, then checked out again.
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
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
import type { PrStack, StackCandidate, StackDone, StackSynced } from '../contract.ts'
import { gatherStackFile, STACK_FILE } from './stack-file.ts'

/** Runs `gh stack` with `args` in `cwd`: how it exited, and what it printed. */
export type GhStack = (cwd: string, args: string[]) => Promise<{ code: number; output: string }>

const GH_STACK_TIMEOUT_MS = 10 * 60_000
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

/** What a member adds on top of the branch below it: its commits' subjects, newest first, and the files it changes. */
export type Layer = { subjects: string[]; files: string[] }

const lines = (out: Buffer) => out.toString().split('\n').filter(Boolean)

/** The files a commit names, refusing any git would read as an option or that leave the repository. */
function pathsOf(paths: unknown): string[] | null {
  if (paths == null) return null
  if (!Array.isArray(paths) || !paths.length || !paths.every((path) => typeof path === 'string' && path && !path.startsWith('-') && !isAbsolute(path) && !path.split('/').includes('..'))) {
    throw badRequest('bad_paths', 'Name the files to commit by their paths in the repository.')
  }
  return paths as string[]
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
   * Commits to `member`, lower on the worktree's stack than its own branch, then restacks the branches above it. It
   * commits `paths` when given, else everything with `all`, what's staged without it, and when `all` is left out, what's
   * staged or everything when nothing is. The change has to apply to `member` as it is, so one that builds on a branch
   * higher up is refused. The commit is written without a checkout, so commit hooks don't run. `fromWorktree` says
   * what's working in the worktree asked for it, so that doesn't hold it back.
   */
  async commit(worktreeId: string, request: Record<string, unknown>, options: { fromWorktree?: boolean } = {}): Promise<StackDone> {
    const { worktree, stack } = this.place(worktreeId)
    const open = stack.members.filter((member) => !member.merged).map((member) => member.branch)
    const member = typeof request.member === 'string' ? request.member : ''
    const message = typeof request.message === 'string' ? request.message.trim() : ''
    if (!message) throw badRequest('message_required', 'A commit needs a message.')
    if (!open.includes(member) || open.indexOf(member) >= open.indexOf(worktree.branch)) {
      throw badRequest('bad_member', `${member || 'That'} isn’t a branch below ${worktree.branch} on its stack.`)
    }
    const paths = pathsOf(request.paths)
    return this.#hold(worktree, async () => {
      const patch = await this.#patch(worktree.path, paths ?? (typeof request.all === 'boolean' ? request.all : 'auto'))
      const heads = await this.#heads(worktree.path, stack)
      const commit = await this.#commitOnto(worktree.path, member, patch, message)
      return this.#letGo(worktree, stack, options.fromWorktree === true, async () => {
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

  /**
   * Makes a chain of open pull requests a `gh stack` stack, from the worktree with its top branch. Each branch is first
   * brought up to its push remote's copy: made here when there's none, and moved on when it's behind. One that has
   * commits both here and there is refused, since the stack would push one over the other.
   */
  async adopt(worktreeId: string, candidate: StackCandidate): Promise<StackDone> {
    const worktree = this.#deps.worktrees.get(worktreeId)
    if (!isLive(worktree)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
    const branches = candidate.members.map((member) => member.branch)
    if (branches.at(-1) !== worktree.branch) throw conflict('not_top', `${worktree.branch} isn't the top of that chain.`)
    return this.#hold(worktree, async () => {
      await this.#catchUp(worktree, await this.#deps.git.pushRemote(worktree.path), branches)
      const made = await this.#deps.run(worktree.path, ['init', '--base', candidate.trunk, ...branches])
      this.#refresh(worktree, [])
      await this.#deps.reread()
      if (made.code !== 0) throw conflict('stack_failed', failureOf(made.output))
      return { message: `Added ${branches.length} branches as a stack into ${candidate.trunk}.`, warning: null }
    })
  }

  /** Brings each branch up to the remote's copy, as `adopt` says. */
  async #catchUp(worktree: Worktree, remote: string, branches: string[]): Promise<void> {
    const remoteRef = (branch: string) => `refs/remotes/${remote}/${branch}`
    const fetched = await this.#exec(worktree.path, ['fetch', '--quiet', remote, ...branches.map((branch) => `+refs/heads/${branch}:${remoteRef(branch)}`)])
    if (fetched.code !== 0) throw conflict('stack_failed', `Couldn't fetch the branches from ${remote}. ${fetched.stderr.trim()}`.trim())
    const listed = await this.#git(worktree.path, ['worktree', 'list', '--porcelain'])
    const checkouts = new Map(listed.split('\n\n').flatMap((block) => {
      const path = /^worktree (.+)$/m.exec(block)?.[1]
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]
      return path && branch ? [[branch, path] as const] : []
    }))
    const known = new Map(this.#deps.worktrees.list(worktree.projectId).map((w) => [canonical(w.path), w]))
    for (const branch of branches) {
      const ours = await this.#sha(worktree.path, `refs/heads/${branch}`)
      const theirs = await this.#sha(worktree.path, remoteRef(branch))
      if (!theirs) {
        if (!ours) throw conflict('stack_failed', `${branch} isn't here or on ${remote}.`)
        continue
      }
      if (!ours) {
        await this.#git(worktree.path, ['branch', '--no-track', branch, theirs])
        continue
      }
      if (ours === theirs || (await this.#ancestor(worktree.path, theirs, ours))) continue
      if (!(await this.#ancestor(worktree.path, ours, theirs))) {
        throw conflict('stack_diverged', `${branch} has commits here that ${remote} doesn't, and ${remote} has commits it doesn't. Bring them together first.`)
      }
      const holder = checkouts.get(branch)
      if (!holder) {
        await this.#git(worktree.path, ['update-ref', `refs/heads/${branch}`, theirs, ours])
        continue
      }
      const gouda = known.get(canonical(holder))
      const name = gouda?.name ?? basename(holder)
      if (gouda) this.#refuseBusy(gouda.id, name)
      if (await this.#dirty(holder, false)) throw conflict('stack_dirty', `${name} has changes on ${branch}, which is behind ${remote}. Commit or stash them first.`)
      await this.#git(holder, ['merge', '--ff-only', '--quiet', theirs])
      if (gouda) void this.#deps.gitStatus.refresh(gouda, { force: true })
    }
  }

  async #sha(root: string, ref: string): Promise<string | null> {
    return (await this.#exec(root, ['rev-parse', '--verify', '--quiet', ref])).stdout.toString().trim() || null
  }

  async #ancestor(root: string, older: string, newer: string): Promise<boolean> {
    return (await this.#exec(root, ['merge-base', '--is-ancestor', older, newer])).code === 0
  }

  /** Pushes each of the stack's open branches to the worktree's push remote. */
  async push(worktreeId: string): Promise<StackDone> {
    const { worktree, stack } = this.place(worktreeId)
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
    const { worktree, stack } = this.place(worktreeId)
    const remote = await this.#deps.git.pushRemote(worktree.path)
    return this.#hold(worktree, () => this.#letGo(worktree, stack, false, async () => {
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

  /**
   * What each open member adds on top of the branch below it, by branch: its commits' subjects, newest first, and the
   * files it changes. The bottom one is read against the trunk as its remote has it, when it has it.
   */
  async layers(worktree: Worktree, stack: PrStack): Promise<Map<string, Layer>> {
    const { baseRemote } = this.#deps.projects.get(worktree.projectId)
    const remoteTrunk = `refs/remotes/${baseRemote}/${stack.trunk}`
    const trunk = (await this.#exec(worktree.path, ['rev-parse', '--verify', '--quiet', remoteTrunk])).code === 0 ? remoteTrunk : `refs/heads/${stack.trunk}`
    const layers = new Map<string, Layer>()
    let below = trunk
    for (const { branch, merged } of stack.members) {
      if (merged) continue
      const at = `refs/heads/${branch}`
      const log = await this.#exec(worktree.path, ['log', '--format=%s', `${below}..${at}`])
      const diff = await this.#exec(worktree.path, ['diff', '--name-only', `${below}...${at}`])
      if (log.code === 0 && diff.code === 0) layers.set(branch, { subjects: lines(log.stdout), files: lines(diff.stdout) })
      below = at
    }
    return layers
  }

  /** The live worktree and the stack its branch is an open member of, refusing with `not_stacked` when it's on none. */
  place(worktreeId: string): { worktree: Worktree; stack: PrStack } {
    const worktree = this.#deps.worktrees.get(worktreeId)
    if (!isLive(worktree)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
    const stack = this.#deps.stacks(worktree.projectId).find((s) => s.members.some((member) => !member.merged && member.branch === worktree.branch))
    if (!stack) throw conflict('not_stacked', `${worktree.branch} isn’t on a stack.`)
    return { worktree, stack }
  }

  /**
   * Gathers the stack files gh stack wrote in the project's worktrees' own git folders into the shared one, `shared`,
   * so Gouda sees their stacks. Not while a stack action has the file lent out.
   */
  async gather(projectId: string, shared: string): Promise<void> {
    const folders = join(shared, 'worktrees')
    const names = await readdir(folders).catch((): string[] => [])
    const left = names.map((name) => join(folders, name)).filter((own) => existsSync(join(own, STACK_FILE)))
    if (!left.length || this.#running.has(projectId)) return
    this.#running.add(projectId)
    try {
      for (const own of left) await gatherStackFile(shared, own).catch(() => undefined)
    } finally {
      this.#running.delete(projectId)
    }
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
   * Runs `work` with the stack file in the worktree's own git folder too, which is where `gh stack` looks, though Gouda
   * keeps the file in the folder every worktree shares. One gh stack wrote there itself is gathered in first, and what
   * `work` wrote goes back to the shared file after.
   */
  async #lend<T>(root: string, work: () => Promise<T>): Promise<T> {
    const [own, shared] = (await this.#git(root, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).trim().split('\n')
    if (own === shared) return work()
    const home = join(shared!, STACK_FILE)
    const lent = join(own!, STACK_FILE)
    try {
      await gatherStackFile(shared!, own!)
    } catch {
      throw conflict('stack_file_here', `gh stack left a stack file in this worktree's own git folder, ${lent}, that Gouda can't read. Move or remove it first.`)
    }
    const text = await readFile(home, 'utf8').catch(() => null)
    if (text != null) await writeFile(lent, text)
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
  async #letGo(worktree: Worktree, stack: PrStack, fromWorktree: boolean, work: () => Promise<string>): Promise<StackDone> {
    const holders = await this.#holders(worktree, stack)
    if (!fromWorktree) this.#refuseBusy(worktree.id, null)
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

  /**
   * The changes to commit as a patch against HEAD: the files `what` names, everything changed with `true`, untracked
   * files too, what's staged with `false`, and with `auto`, what's staged or everything when nothing is.
   */
  async #patch(root: string, what: string[] | boolean | 'auto'): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'gouda-stack-'))
    try {
      const env = { GIT_INDEX_FILE: join(dir, 'index') }
      if (Array.isArray(what)) {
        // Only the named files are read, against a fresh index of HEAD.
        await this.#git(root, ['read-tree', 'HEAD'], env)
        await this.#git(root, ['add', '-A', '--', ...what], env)
      } else {
        const own = (await this.#git(root, ['rev-parse', '--git-path', 'index'])).trim()
        // A copy of the worktree's index keeps what git knows of each file, so adding everything needn't read them all.
        await copyFile(isAbsolute(own) ? own : join(root, own), env.GIT_INDEX_FILE)
        const staged = what === 'auto' ? await this.#diff(root, env) : null
        if (staged?.length) return staged
        if (what !== false) await this.#git(root, ['add', '-A'], env)
      }
      const patch = await this.#diff(root, env)
      if (!patch.length) throw conflict('nothing_staged', what === false ? 'Nothing is staged to commit.' : 'Nothing has changed to commit.')
      return patch
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /** What `env`'s index changes against HEAD, as a binary patch. */
  async #diff(root: string, env: NodeJS.ProcessEnv): Promise<Buffer> {
    const patch = await this.#exec(root, ['diff', '--cached', '--binary'], env)
    if (patch.code !== 0) throw conflict('stack_failed', patch.stderr.trim() || 'git diff failed.')
    return patch.stdout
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
