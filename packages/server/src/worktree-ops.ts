import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isProjectFolder, MAIN, type ArchivedWorktree, type Project, type SweptWorktree, type Worktree, type WorktreeOrigin } from '@gouda/protocol/domain.ts'
import { baseBranchChoices } from '@gouda/core/command/base-choices.ts'
import { branchFromName } from '@gouda/core/command/branch-name.ts'
import type { CommandContext } from '@gouda/core/command/context.ts'
import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import { commandEnv, substituteCommand } from '@gouda/core/command/template.ts'
import { worktreePath } from '@gouda/core/worktrees/list.ts'
import { runShell, type ShellOptions, type ShellResult } from './exec.ts'
import { GitError, type Git } from './git.ts'
import { badRequest, conflict } from './http.ts'
import type { ProcessRegistry } from './processes.ts'
import type { ProjectStore } from './projects.ts'
import type { SettingsStore } from './settings.ts'
import type { WorktreeStore } from './worktrees.ts'

const MAX_LOG = 64 * 1024
const LOG_FLUSH_MS = 300
const SCRIPT_TIMEOUT_MS = 30 * 60_000
/** How long a worktree goes untouched before the regular sweep takes it. */
export const SWEEP_IDLE_MS = 24 * 60 * 60_000
/** How long a worktree goes untouched before Clean up now takes it. */
export const CLEAN_UP_IDLE_MS = 60 * 60_000
/** A worktree's folder can hold gigabytes of dependencies and builds. */
const SWEEP_REMOVE_TIMEOUT_MS = 10 * 60_000

export type WorktreeHook = (worktree: Worktree) => void | Promise<void>
export type ProjectHook = (project: Project) => void | Promise<void>
/** `request` is the archive request's body, so a plugin can act on choices the user made when archiving. */
export type ArchiveHook = (worktree: Worktree, request: Record<string, unknown>) => void | Promise<void>

/**
 * `new` makes a branch and worktree, `branch` makes a worktree for a branch that has none,
 * `existing` adopts a worktree git already has.
 */
export type CreateInput = { kind?: unknown; name?: unknown; branch?: unknown; base?: unknown; path?: unknown }

export type WorktreeChoices = {
  defaultBranch: string
  branches: string[]
  freeWorktrees: Array<{ path: string; branch: string }>
  /** Branches with no worktree, newest first. A remote one only appears when there's no local branch of that name. */
  freeBranches: FreeBranch[]
}

export type FreeBranch = { branch: string; remote: string | null; updatedAt: number }

/** How a worktree's provisioning ended: ready to work in, or failed with the reason. */
export type Provisioned = { status: 'ready'; worktree: Worktree } | { status: 'failed'; error: string }

const duration = (ms: number): string => {
  if (ms < 60_000) return `${ms}ms`
  const count = Math.round(ms / 60_000)
  return `${count} minute${count === 1 ? '' : 's'}`
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Why git couldn't remove a worktree's folder, from its error. */
function keptBecause(error: unknown): string {
  const message = error instanceof GitError ? error.stderr : error instanceof Error ? error.message : String(error)
  if (message.includes('is not a working tree') || /\.git' does not exist/.test(message)) return 'git no longer treats it as a worktree'
  return (message.match(/fatal: (.*)/)?.[1] ?? message).trim().replace(/\.$/, '')
}

export class WorktreeOps {
  readonly #archiveHooks: ArchiveHook[] = []
  readonly #deleteHooks: WorktreeHook[] = []
  readonly #removeProjectHooks: ProjectHook[] = []
  readonly #git: Git
  readonly #projects: ProjectStore
  readonly #worktrees: WorktreeStore
  readonly #settings: SettingsStore
  readonly #env: NodeJS.ProcessEnv
  readonly #processes: ProcessRegistry
  readonly #scriptTimeoutMs: number
  readonly #stopping = new AbortController()
  readonly #pending = new Map<string, Promise<Provisioned>>()
  #sweeping: Promise<unknown> = Promise.resolve()

  constructor(deps: {
    git: Git
    projects: ProjectStore
    worktrees: WorktreeStore
    settings: SettingsStore
    processes: ProcessRegistry
    env: NodeJS.ProcessEnv
    scriptTimeoutMs?: number
  }) {
    this.#git = deps.git
    this.#projects = deps.projects
    this.#worktrees = deps.worktrees
    this.#settings = deps.settings
    this.#processes = deps.processes
    this.#env = deps.env
    this.#scriptTimeoutMs = deps.scriptTimeoutMs ?? SCRIPT_TIMEOUT_MS
  }

  /** What the new-worktree dialog can offer: base branches, and worktrees and branches git has that nobody uses. */
  async choices(projectId: string): Promise<WorktreeChoices> {
    const project = this.#projects.get(projectId)
    const [local, remote, freeWorktrees, freeBranches] = await Promise.all([
      this.#git.localBranches(project.repoPath),
      this.#git.remoteBranches(project.repoPath),
      this.#freeWorktrees(project),
      this.#freeBranches(project),
    ])
    return {
      defaultBranch: project.defaultBranch,
      branches: baseBranchChoices({ local, remote, defaultBranch: project.defaultBranch }),
      freeWorktrees,
      freeBranches,
    }
  }

  /**
   * Gives every project its project folder, on whatever is checked out there. A project left without one, as archiving
   * it once could, gets its last one back with the name it had, or a new one named Main.
   */
  async keepProjectFolders(): Promise<void> {
    for (const project of this.#projects.list()) {
      const folders = this.#worktrees.list(project.id).filter((w) => w.isPrimary)
      if (folders.some((w) => w.archivedAt == null)) continue
      const branch = (await this.#git.currentBranch(project.repoPath).catch(() => null)) ?? project.defaultBranch
      const last = folders.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))[0]
      if (!last) {
        this.#worktrees.insertPrimary(project, branch)
        continue
      }
      this.#worktrees.update(last.id, { archivedAt: null })
      this.#worktrees.followBranch(last.id, branch)
    }
  }

  /** `origin` marks the worktree as made by something other than a person. A kind it doesn't name makes a new branch. */
  async create(projectId: string, input: CreateInput, options: { origin?: WorktreeOrigin } = {}): Promise<Worktree> {
    const project = this.#projects.get(projectId)
    if (input.kind === 'branch') return this.#createForBranch(project, input, options.origin)
    if (input.kind === 'existing') {
      const worktree = await this.#adopt(project, input, options.origin)
      this.#track(worktree.id, Promise.resolve(), null)
      return worktree
    }
    return this.#createNew(project, input, options.origin)
  }

  /**
   * How the worktree's provisioning ends, waiting for it when it is still going. One left creating by a
   * service that stopped part-way never finishes, so it reads as failed.
   */
  provisioned(id: string): Promise<Provisioned> {
    return this.#pending.get(id) ?? Promise.resolve(this.#outcome(id))
  }

  #outcome(id: string): Provisioned {
    let worktree
    try {
      worktree = this.#worktrees.get(id)
    } catch {
      return { status: 'failed', error: 'The worktree is gone.' }
    }
    const { provisioning } = worktree
    if (!provisioning) return { status: 'ready', worktree }
    if (provisioning.status === 'failed') return { status: 'failed', error: provisioning.error ?? 'Worktree creation failed.' }
    return { status: 'failed', error: 'The worktree was still being created when Gouda stopped.' }
  }

  async #adopt(project: Project, input: CreateInput, origin: WorktreeOrigin | undefined): Promise<Worktree> {
    const wanted = typeof input.path === 'string' ? canonical(input.path) : ''
    const free = (await this.#freeWorktrees(project)).find((w) => canonical(w.path) === wanted)
    if (!free) throw conflict('worktree_not_free', "That isn't a worktree of this repo that Gouda can adopt.")
    const typed = typeof input.name === 'string' ? input.name.trim() : ''
    return this.#worktrees.insert({ projectId: project.id, name: typed || free.branch, nameCustom: !!typed, branch: free.branch, path: free.path, isPrimary: false, provisioning: null, origin })
  }

  async #freeWorktrees(project: Project): Promise<Array<{ path: string; branch: string }>> {
    const root = canonical(project.repoPath)
    const claimed = new Set(this.#worktrees.list(project.id).filter((w) => w.archivedAt == null).map((w) => canonical(w.path)))
    return (await this.#git.worktrees(project.repoPath))
      .filter((w) => !w.bare && !w.prunable && w.branch != null && canonical(w.path) !== root && !claimed.has(canonical(w.path)))
      .map((w) => ({ path: w.path, branch: w.branch! }))
  }

  async #freeBranches(project: Project): Promise<FreeBranch[]> {
    const [refs, worktrees] = await Promise.all([this.#git.branchRefs(project.repoPath), this.#git.worktrees(project.repoPath)])
    const taken = new Set([
      ...worktrees.flatMap((w) => (w.branch ? [w.branch] : [])),
      ...this.#worktrees.list(project.id).filter((w) => w.archivedAt == null).map((w) => w.branch),
    ])
    const local = new Set(refs.filter((r) => r.remote == null).map((r) => r.branch))
    const seen = new Set<string>()
    return refs.filter((r) => {
      if (taken.has(r.branch) || seen.has(r.branch) || (r.remote != null && local.has(r.branch))) return false
      seen.add(r.branch)
      return true
    })
  }

  async #createForBranch(project: Project, input: CreateInput, origin: WorktreeOrigin | undefined): Promise<Worktree> {
    const wanted = typeof input.branch === 'string' ? input.branch.trim() : ''
    const free = (await this.#freeBranches(project)).find((b) => b.branch === wanted)
    if (!free) throw conflict('branch_not_free', `${wanted || 'That branch'} already has a worktree, or doesn't exist.`)
    const typed = typeof input.name === 'string' ? input.name.trim() : ''
    const worktree = this.#worktrees.insert({
      projectId: project.id,
      name: typed || free.branch,
      nameCustom: !!typed,
      branch: free.branch,
      path: worktreePath(project.repoPath, free.branch),
      isPrimary: false,
      provisioning: { status: 'running', log: '' },
      origin,
    })
    this.#track(worktree.id, this.#provision(project, worktree, '', free.remote ? `${free.remote}/${free.branch}` : undefined), null)
    return worktree
  }

  #activeFolder(projectId: string): Worktree | undefined {
    return this.#worktrees.list(projectId).find(isProjectFolder)
  }

  /** Inserts the row straight away in a provisioning state; the git work carries on in the background. */
  #createNew(project: Project, input: CreateInput, origin: WorktreeOrigin | undefined): Worktree {
    const projectId = project.id
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name) throw badRequest('invalid_name', 'Give the worktree a name.')
    const branch = typeof input.branch === 'string' && input.branch.trim() ? input.branch.trim() : branchFromName(name)
    if (!branch) throw badRequest('invalid_name', `"${name}" doesn't make a usable branch name.`)
    if (!isSafeBranchName(branch)) throw badRequest('unsafe_branch', `"${branch}" isn't a safe branch name.`)
    const base = typeof input.base === 'string' && input.base.trim() ? input.base.trim() : project.defaultBranch
    if (!isSafeBranchName(base)) throw badRequest('unsafe_branch', `"${base}" isn't a safe base branch.`)
    if (this.#worktrees.list(projectId).some((w) => w.branch === branch && w.archivedAt == null)) {
      throw conflict('duplicate_branch', `A worktree for ${branch} already exists.`)
    }

    const worktree = this.#worktrees.insert({
      projectId,
      name,
      nameCustom: true,
      branch,
      path: worktreePath(project.repoPath, branch),
      isPrimary: false,
      provisioning: { status: 'running', log: '' },
      origin,
    })
    this.#track(worktree.id, this.#provision(project, worktree, base), base)
    return worktree
  }

  /** Runs before a worktree is archived, while its folder still exists: stop anything running in it. */
  onArchive(hook: ArchiveHook): void {
    this.#archiveHooks.push(hook)
  }

  /** Runs when a worktree record is deleted: drop anything stored against it. */
  onDelete(hook: WorktreeHook): void {
    this.#deleteHooks.push(hook)
  }

  /** Runs when a project is forgotten, after its worktrees' delete hooks: drop anything stored against it. */
  onRemoveProject(hook: ProjectHook): void {
    this.#removeProjectHooks.push(hook)
  }

  /**
   * Archives a worktree, removing its folder. Once the archive hooks have run, the worktree is archived even when git
   * can't remove the folder: the folder stays, and `folderKept` says why.
   */
  async archive(id: string, options: { force?: boolean; request?: Record<string, unknown> } = {}): Promise<ArchivedWorktree> {
    const request = options.request ?? {}
    const worktree = this.#worktrees.get(id)
    if (worktree.archivedAt != null) return worktree
    if (worktree.isPrimary) throw conflict('project_folder', `${MAIN} is the project folder, so it stays.`)
    if (worktree.provisioning) throw conflict('worktree_provisioning', 'Wait for the worktree to finish creating.')
    const project = this.#projects.get(worktree.projectId)

    const present = existsSync(worktree.path)
    if (present && !options.force) {
      const status = await this.#git.status(worktree.path).catch(() => null)
      if (status?.dirty) {
        throw conflict('worktree_dirty', `${worktree.name} has ${status.modified + status.untracked} uncommitted changes.`)
      }
    }

    for (const hook of this.#archiveHooks) await hook(worktree, request)

    let folderKept: string | undefined
    if (present) {
      const custom = this.#settings.get().removeWorktreeCommand
      let removed = false
      if (custom) {
        const ctx = this.#context(project, worktree, '')
        const result = await this.#script(substituteCommand(custom, ctx), { cwd: project.repoPath, env: { ...this.#env, ...commandEnv(ctx) } })
        removed = result.code === 0
      } else {
        removed = (await this.#git.tryRun(project.repoPath, ['worktree', 'remove', ...(options.force ? ['--force'] : []), worktree.path])) != null
      }
      if (!removed && existsSync(worktree.path)) {
        folderKept = await this.#git.run(project.repoPath, ['worktree', 'remove', '--force', worktree.path]).then(() => undefined, keptBecause)
      }
    }
    await this.#git.tryRun(project.repoPath, ['worktree', 'prune'])
    const archived = this.#worktrees.update(id, { archivedAt: Date.now() })
    return folderKept ? { ...archived, folderKept } : archived
  }

  async restore(id: string): Promise<Worktree> {
    const worktree = this.#worktrees.get(id)
    if (worktree.archivedAt == null) return worktree
    const project = this.#projects.get(worktree.projectId)
    if (worktree.isPrimary) {
      if (this.#activeFolder(project.id)) {
        throw conflict('project_folder_in_use', 'Another worktree is using the project folder. Archive it first.')
      }
      const branch = (await this.#git.currentBranch(project.repoPath)) ?? worktree.branch
      this.#worktrees.update(id, { archivedAt: null })
      return this.#worktrees.followBranch(id, branch)
    }
    if (!(await this.#git.branchExists(project.repoPath, worktree.branch))) {
      throw conflict('branch_missing', `The ${worktree.branch} branch no longer exists.`)
    }
    if (this.#worktrees.list(project.id).some((w) => w.id !== id && w.branch === worktree.branch && w.archivedAt == null)) {
      throw conflict('duplicate_branch', `Another worktree already has ${worktree.branch} checked out.`)
    }
    await this.#git.tryRun(project.repoPath, ['worktree', 'prune'])
    mkdirSync(dirname(worktree.path), { recursive: true })
    await this.#git.run(project.repoPath, ['worktree', 'add', worktree.path, worktree.branch])
    return this.#worktrees.update(id, { archivedAt: null })
  }

  /** Forgets an archived worktree, or one whose creation failed. */
  async delete(id: string): Promise<void> {
    const worktree = this.#worktrees.get(id)
    if (worktree.provisioning?.status !== 'failed' && worktree.archivedAt == null) {
      throw conflict('worktree_live', 'Archive the worktree before deleting it.')
    }
    for (const hook of this.#deleteHooks) await hook(worktree)
    this.#worktrees.delete(id)
  }

  /** Forgets a project: its worktrees' delete hooks run first, so nothing keeps running in them. Files stay on disk. */
  async removeProject(projectId: string): Promise<void> {
    const project = this.#projects.get(projectId)
    for (const worktree of this.#worktrees.list(projectId)) {
      for (const hook of this.#deleteHooks) await hook(worktree)
    }
    for (const hook of this.#removeProjectHooks) await hook(project)
    this.#projects.remove(projectId)
  }

  #context(project: Project, worktree: Worktree, base: string): CommandContext {
    return {
      branch: worktree.branch,
      path: worktree.path,
      repo_path: project.repoPath,
      color: project.colour,
      pr_number: worktree.prNumber ? String(worktree.prNumber) : '',
      pr_url: '',
      repo: project.githubRepo ?? '',
      base,
    }
  }

  /** Stops the project's commands still running, then waits for in-flight provisioning, so shutdown doesn't cut a git command short. */
  async drain(): Promise<void> {
    this.#stopping.abort()
    await Promise.all([...this.#pending.values(), this.#sweeping])
  }

  /**
   * Removes the worktrees in each project's worktrees folder that Gouda doesn't hold, once their branch is merged into
   * the default branch and git hasn't touched them for `idleMs`. Their branches stay. Git keeps any with uncommitted or
   * untracked files, or that are locked. One sweep runs at a time.
   */
  sweep(idleMs: number): Promise<SweptWorktree[]> {
    const run = this.#sweeping.then(() => this.#sweep(idleMs))
    this.#sweeping = run.catch(() => undefined)
    return run
  }

  async #sweep(idleMs: number): Promise<SweptWorktree[]> {
    const swept: SweptWorktree[] = []
    for (const project of this.#projects.list()) {
      const folder = `${canonical(dirname(worktreePath(project.repoPath, '-')))}/`
      const held = () => new Set(this.#worktrees.list(project.id).filter((w) => w.archivedAt == null).map((w) => canonical(w.path)))
      const found = (await this.#git.worktrees(project.repoPath)).filter((w) => !w.bare && !w.prunable && w.branch != null && w.branch !== project.defaultBranch)
      const before = swept.length
      for (const { path, branch } of found) {
        if (this.#stopping.signal.aborted) return swept
        if (!canonical(path).startsWith(folder) || !(await this.#merged(project, branch!)) || !(await this.#idle(path, idleMs)) || held().has(canonical(path))) continue
        if (!(await this.#git.run(project.repoPath, ['worktree', 'remove', path], { timeoutMs: SWEEP_REMOVE_TIMEOUT_MS }).then(() => true, () => false))) continue
        swept.push({ projectId: project.id, path, branch: branch! })
      }
      if (swept.length > before) await this.#git.tryRun(project.repoPath, ['worktree', 'prune'])
    }
    return swept
  }

  async #merged(project: Project, branch: string): Promise<boolean> {
    for (const into of [`refs/heads/${project.defaultBranch}`, `refs/remotes/${project.baseRemote}/${project.defaultBranch}`]) {
      if ((await this.#git.tryRun(project.repoPath, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, into])) != null) return true
    }
    return false
  }

  /** Whether git's index for the worktree at `path` has gone unwritten for `idleMs`. */
  async #idle(path: string, idleMs: number): Promise<boolean> {
    const index = await this.#git.tryRun(path, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
    const written = index ? statSync(index, { throwIfNoEntry: false })?.mtimeMs : undefined
    return written != null && Date.now() - written >= idleMs
  }

  /** One of the project's own commands, which can't outlive its timeout or shutdown. */
  #script(command: string, options: Pick<ShellOptions, 'cwd' | 'env' | 'onOutput'>): Promise<ShellResult> {
    return runShell(command, { ...options, timeoutMs: this.#scriptTimeoutMs, signal: this.#stopping.signal, processes: this.#processes })
  }

  #scriptFailed(name: string, result: ShellResult): string {
    if (result.timedOut) return `${name} didn't finish within ${duration(this.#scriptTimeoutMs)}.`
    if (result.aborted) return `${name} was stopped when Gouda quit.`
    return `${name} exited with ${result.code}.`
  }

  /** Keeps the provisioning awaitable while it runs, and says the worktree was created once it is ready. */
  #track(id: string, work: Promise<void>, base: string | null): void {
    const done = work.catch(() => undefined).then(() => {
      this.#pending.delete(id)
      const outcome = this.#outcome(id)
      if (outcome.status === 'ready') this.#worktrees.created(outcome.worktree, base)
      return outcome
    })
    this.#pending.set(id, done)
  }

  /** `track` names a remote branch to check out as a new local one, instead of cutting from `base`. */
  async #provision(project: Project, worktree: Worktree, base: string, track?: string): Promise<void> {
    let log = ''
    let timer: ReturnType<typeof setTimeout> | null = null
    const flush = () => {
      timer = null
      this.#worktrees.update(worktree.id, { provisioning: { status: 'running', log } })
    }
    const append = (text: string) => {
      log = (log + text).slice(-MAX_LOG)
      timer ??= setTimeout(flush, LOG_FLUSH_MS)
    }
    const fail = (error: string) => {
      if (timer) clearTimeout(timer)
      this.#worktrees.update(worktree.id, { provisioning: { status: 'failed', log, error } })
    }

    const ctx = this.#context(project, worktree, base)
    let env = { ...this.#env, ...commandEnv(ctx) }

    let path = worktree.path
    try {
      const exists = await this.#git.branchExists(project.repoPath, worktree.branch)
      const custom = this.#settings.get().createWorktreeCommand
      if (custom && !exists && !track) {
        const command = substituteCommand(custom, ctx)
        append(`$ ${command}\n`)
        const result = await this.#script(command, { cwd: project.repoPath, env, onOutput: append })
        if (result.code !== 0) return fail(this.#scriptFailed('Create command', result))
        // Tools like wt choose their own folder, so ask git where the branch landed.
        const made = (await this.#git.worktrees(project.repoPath)).find((w) => w.branch === worktree.branch && !w.bare)
        if (!made) return fail(`The create command finished, but git has no worktree for ${worktree.branch}.`)
        if (made.path !== path) {
          path = this.#worktrees.update(worktree.id, { path: made.path }).path
          env = { ...this.#env, ...commandEnv({ ...ctx, path }) }
        }
      } else {
        mkdirSync(dirname(path), { recursive: true })
        const args = exists
          ? ['worktree', 'add', worktree.path, worktree.branch]
          : track
            ? ['worktree', 'add', worktree.path, '-b', worktree.branch, '--track', track]
            : ['worktree', 'add', worktree.path, '-b', worktree.branch, base]
        append(`$ git ${args.join(' ')}\n`)
        try {
          append(await this.#git.run(project.repoPath, args))
        } catch (error) {
          append(`${error instanceof Error ? error.message : error}\n`)
          return fail(exists ? `Couldn't attach a worktree to ${worktree.branch}.` : `Couldn't create ${worktree.branch} from ${track ?? base}.`)
        }
      }

      const command = this.#projects.get(project.id).postCreateCommand
      if (command) {
        append(`$ ${command}\n`)
        const result = await this.#script(command, { cwd: path, env, onOutput: append })
        if (result.code !== 0) return fail(this.#scriptFailed('Post-create command', result))
      }
      if (timer) clearTimeout(timer)
      this.#worktrees.update(worktree.id, { provisioning: null })
    } catch (error) {
      append(`${error instanceof Error ? error.message : error}\n`)
      fail('Worktree creation failed.')
    }
  }
}
