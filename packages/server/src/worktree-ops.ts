import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { baseBranchChoices } from '@gouda/core/command/base-choices.ts'
import { branchFromName } from '@gouda/core/command/branch-name.ts'
import type { CommandContext } from '@gouda/core/command/context.ts'
import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import { commandEnv, substituteCommand } from '@gouda/core/command/template.ts'
import { worktreePath } from '@gouda/core/worktrees/list.ts'
import { runShell } from './exec.ts'
import type { Git } from './git.ts'
import { badRequest, conflict } from './http.ts'
import type { ProjectStore } from './projects.ts'
import type { SettingsStore } from './settings.ts'
import type { WorktreeStore } from './worktrees.ts'

const MAX_LOG = 64 * 1024
const LOG_FLUSH_MS = 300

export type WorktreeHook = (worktree: Worktree) => void | Promise<void>

export class WorktreeOps {
  readonly #archiveHooks: WorktreeHook[] = []
  readonly #deleteHooks: WorktreeHook[] = []
  readonly #git: Git
  readonly #projects: ProjectStore
  readonly #worktrees: WorktreeStore
  readonly #settings: SettingsStore
  readonly #env: NodeJS.ProcessEnv
  readonly #pending = new Set<Promise<void>>()

  constructor(deps: { git: Git; projects: ProjectStore; worktrees: WorktreeStore; settings: SettingsStore; env: NodeJS.ProcessEnv }) {
    this.#git = deps.git
    this.#projects = deps.projects
    this.#worktrees = deps.worktrees
    this.#settings = deps.settings
    this.#env = deps.env
  }

  async branches(projectId: string): Promise<{ defaultBranch: string; branches: string[] }> {
    const project = this.#projects.get(projectId)
    const [local, remote] = await Promise.all([this.#git.localBranches(project.repoPath), this.#git.remoteBranches(project.repoPath)])
    return { defaultBranch: project.defaultBranch, branches: baseBranchChoices({ local, remote, defaultBranch: project.defaultBranch }) }
  }

  /** Inserts the row straight away in a provisioning state; the git work carries on in the background. */
  create(projectId: string, input: { name?: unknown; branch?: unknown; base?: unknown }): Worktree {
    const project = this.#projects.get(projectId)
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
      branch,
      path: worktreePath(project.repoPath, branch),
      isPrimary: false,
      provisioning: { status: 'running', log: '' },
    })
    this.#track(this.#provision(project, worktree, base))
    return worktree
  }

  /** Runs before a worktree is archived, while its folder still exists: stop anything running in it. */
  onArchive(hook: WorktreeHook): void {
    this.#archiveHooks.push(hook)
  }

  /** Runs when a worktree record is deleted: drop anything stored against it. */
  onDelete(hook: WorktreeHook): void {
    this.#deleteHooks.push(hook)
  }

  async archive(id: string, options: { force?: boolean } = {}): Promise<Worktree> {
    const worktree = this.#worktrees.get(id)
    if (worktree.isPrimary) throw badRequest('primary_worktree', "The project's main checkout can't be archived.")
    if (worktree.archivedAt != null) return worktree
    if (worktree.provisioning) throw conflict('worktree_provisioning', 'Wait for the worktree to finish creating.')
    const project = this.#projects.get(worktree.projectId)

    const present = existsSync(worktree.path)
    if (present && !options.force) {
      const status = await this.#git.status(worktree.path).catch(() => null)
      if (status?.dirty) {
        throw conflict('worktree_dirty', `${worktree.name} has ${status.modified + status.untracked} uncommitted changes.`)
      }
    }

    for (const hook of this.#archiveHooks) await hook(worktree)

    if (present) {
      const custom = this.#settings.get().removeWorktreeCommand
      let removed = false
      if (custom) {
        const ctx = this.#context(project, worktree, '')
        const result = await runShell(substituteCommand(custom, ctx), { cwd: project.repoPath, env: { ...this.#env, ...commandEnv(ctx) } })
        removed = result.code === 0
      } else {
        removed = (await this.#git.tryRun(project.repoPath, ['worktree', 'remove', ...(options.force ? ['--force'] : []), worktree.path])) != null
      }
      if (!removed && existsSync(worktree.path)) {
        await this.#git.run(project.repoPath, ['worktree', 'remove', '--force', worktree.path])
      }
    }
    await this.#git.tryRun(project.repoPath, ['worktree', 'prune'])
    return this.#worktrees.update(id, { archivedAt: Date.now() })
  }

  async restore(id: string): Promise<Worktree> {
    const worktree = this.#worktrees.get(id)
    if (worktree.archivedAt == null) return worktree
    const project = this.#projects.get(worktree.projectId)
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
    if (worktree.isPrimary) throw badRequest('primary_worktree', "The project's main checkout can't be removed.")
    if (worktree.provisioning?.status !== 'failed' && worktree.archivedAt == null) {
      throw conflict('worktree_live', 'Archive the worktree before deleting it.')
    }
    for (const hook of this.#deleteHooks) await hook(worktree)
    this.#worktrees.delete(id)
  }

  /** Forgets a project: its worktrees' delete hooks run first, so nothing keeps running in them. Files stay on disk. */
  async removeProject(projectId: string): Promise<void> {
    this.#projects.get(projectId)
    for (const worktree of this.#worktrees.list(projectId)) {
      for (const hook of this.#deleteHooks) await hook(worktree)
    }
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

  /** Waits for in-flight provisioning, so shutdown doesn't cut a git command short. */
  async drain(): Promise<void> {
    await Promise.all([...this.#pending])
  }

  #track(work: Promise<void>): void {
    this.#pending.add(work)
    void work.finally(() => this.#pending.delete(work))
  }

  async #provision(project: Project, worktree: Worktree, base: string): Promise<void> {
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
    const env = { ...this.#env, ...commandEnv(ctx) }

    try {
      mkdirSync(dirname(worktree.path), { recursive: true })
      const exists = await this.#git.branchExists(project.repoPath, worktree.branch)
      const custom = this.#settings.get().createWorktreeCommand
      if (custom && !exists) {
        const command = substituteCommand(custom, ctx)
        append(`$ ${command}\n`)
        const result = await runShell(command, { cwd: project.repoPath, env, onOutput: append })
        if (result.code !== 0) return fail(`Create command exited with ${result.code}.`)
      } else {
        const args = exists
          ? ['worktree', 'add', worktree.path, worktree.branch]
          : ['worktree', 'add', worktree.path, '-b', worktree.branch, base]
        append(`$ git ${args.join(' ')}\n`)
        try {
          append(await this.#git.run(project.repoPath, args))
        } catch (error) {
          append(`${error instanceof Error ? error.message : error}\n`)
          return fail(exists ? `Couldn't attach a worktree to ${worktree.branch}.` : `Couldn't create ${worktree.branch} from ${base}.`)
        }
      }

      const command = this.#projects.get(project.id).postCreateCommand
      if (command) {
        append(`$ ${command}\n`)
        const result = await runShell(command, { cwd: worktree.path, env, onOutput: append })
        if (result.code !== 0) return fail(`Post-create command exited with ${result.code}.`)
      }
      if (timer) clearTimeout(timer)
      this.#worktrees.update(worktree.id, { provisioning: null })
    } catch (error) {
      append(`${error instanceof Error ? error.message : error}\n`)
      fail('Worktree creation failed.')
    }
  }
}
