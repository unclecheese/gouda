// The stacks `gh stack` keeps for a repo, read from the file it writes in the git folder every worktree shares.
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { Project } from '@gouda/protocol/domain.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { PrStack, ProjectStacks, StackMember } from '../contract.ts'

const STACK_FILE = 'gh-stack'

type Raw = { branch?: unknown; pullRequest?: { number?: unknown; merged?: unknown } | null }

/** The stacks in `gh stack`'s file, leaving out any it can't read. Throws when the file isn't JSON. */
export function parseStacks(text: string): PrStack[] {
  const file = JSON.parse(text) as { stacks?: unknown }
  if (!Array.isArray(file.stacks)) return []
  return file.stacks.flatMap((stack: { id?: unknown; trunk?: { branch?: unknown }; branches?: unknown }) => {
    if (!Array.isArray(stack?.branches) || typeof stack.trunk?.branch !== 'string') return []
    const members = (stack.branches as Raw[]).flatMap((raw): StackMember[] => {
      if (typeof raw?.branch !== 'string') return []
      const pr = raw.pullRequest
      return [{ branch: raw.branch, pr: typeof pr?.number === 'number' ? pr.number : null, merged: pr?.merged === true }]
    })
    return members.length ? [{ id: String(stack.id ?? members[0]!.branch), trunk: stack.trunk.branch, members }] : []
  })
}

type StackWatchDeps = Pick<ServiceContext, 'projects' | 'git' | 'events'> & { intervalMs: number }

/**
 * Each project's stacks, read when the file changes. The file is looked at every interval, which costs a stat
 * per project, and `github:stacks` is published when what it holds changes.
 */
export class StackWatch {
  readonly #deps: StackWatchDeps
  readonly #folders = new Map<string, Promise<string | null>>()
  readonly #seen = new Map<string, number>()
  #stacks: ProjectStacks = {}
  #timer: ReturnType<typeof setInterval> | null = null
  #reading: Promise<void> | null = null

  constructor(deps: StackWatchDeps) {
    this.#deps = deps
  }

  all(): ProjectStacks {
    return this.#stacks
  }

  start(): void {
    if (this.#timer) return
    void this.read()
    this.#timer = setInterval(() => void this.read(), this.#deps.intervalMs)
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
    await this.#reading
  }

  /** Looks at every project's file, rereading those that changed. One read at a time. */
  read(): Promise<void> {
    this.#reading ??= this.#readAll().finally(() => (this.#reading = null))
    return this.#reading
  }

  async #readAll(): Promise<void> {
    const projects = this.#deps.projects.list()
    const next: ProjectStacks = {}
    for (const project of projects) {
      const stacks = await this.#readProject(project)
      if (stacks.length) next[project.id] = stacks
    }
    if (JSON.stringify(next) === JSON.stringify(this.#stacks)) return
    this.#stacks = next
    this.#deps.events.publish('github:stacks', next satisfies ProjectStacks)
  }

  async #readProject(project: Project): Promise<PrStack[]> {
    const folder = await this.#folder(project)
    if (!folder) return []
    const path = join(folder, STACK_FILE)
    let changed: number
    try {
      changed = statSync(path).mtimeMs
    } catch {
      this.#seen.delete(project.id)
      return []
    }
    if (this.#seen.get(project.id) === changed) return this.#stacks[project.id] ?? []
    try {
      const stacks = parseStacks(readFileSync(path, 'utf8'))
      this.#seen.set(project.id, changed)
      return stacks
    } catch {
      // Caught mid-write, or not a file Gouda can read: what it had stands until the next look.
      return this.#stacks[project.id] ?? []
    }
  }

  /** The git folder a project's worktrees share, asked of git once. */
  #folder(project: Project): Promise<string | null> {
    let folder = this.#folders.get(project.repoPath)
    if (!folder) {
      folder = this.#deps.git.tryRun(project.repoPath, ['rev-parse', '--git-common-dir']).then((out) => {
        const dir = out?.trim()
        return dir ? (isAbsolute(dir) ? dir : join(project.repoPath, dir)) : null
      })
      this.#folders.set(project.repoPath, folder)
    }
    return folder
  }
}
