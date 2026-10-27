// The stacks `gh stack` keeps for a repo, read from the file it writes in the git folder every worktree shares.
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { Project } from '@gouda/protocol/domain.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { PrStack, ProjectStacks, StackMember } from '../contract.ts'
import { STACK_FILE } from './stack-file.ts'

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

type StackWatchDeps = Pick<ServiceContext, 'projects' | 'git' | 'events'> & {
  intervalMs: number
  /** The project's open pull requests by their head branch, as Gouda last listed them, for members the file has no pull request for. */
  openPulls?(project: Project): ReadonlyMap<string, { number: number }>
  /** Gathers the stack files gh stack wrote in the project's worktrees into `folder`, the one they share, before it's read. */
  gather?(project: Project, folder: string): Promise<void>
}

/**
 * Each project's stacks, read when the file changes. The file is looked at every interval, which costs a stat
 * per project, and `github:stacks` is published when what it holds changes. A member the file names no pull request
 * for, as `gh stack init` leaves them until a sync, gets the open one from its branch, which it keeps once it merges.
 */
export class StackWatch {
  readonly #deps: StackWatchDeps
  readonly #folders = new Map<string, Promise<string | null>>()
  readonly #seen = new Map<string, number>()
  readonly #parsed = new Map<string, PrStack[]>()
  readonly #found = new Map<string, number>()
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
    return this.#withPulls(project, await this.#parse(project))
  }

  async #parse(project: Project): Promise<PrStack[]> {
    const folder = await this.#folder(project)
    if (!folder) return []
    await this.#deps.gather?.(project, folder).catch(() => undefined)
    const path = join(folder, STACK_FILE)
    let changed: number
    try {
      changed = statSync(path).mtimeMs
    } catch {
      this.#seen.delete(project.id)
      this.#parsed.delete(project.id)
      return []
    }
    if (this.#seen.get(project.id) === changed) return this.#parsed.get(project.id) ?? []
    try {
      const stacks = parseStacks(readFileSync(path, 'utf8'))
      this.#seen.set(project.id, changed)
      this.#parsed.set(project.id, stacks)
      return stacks
    } catch {
      // Caught mid-write, or not a file Gouda can read: what it had stands until the next look.
      return this.#parsed.get(project.id) ?? []
    }
  }

  #withPulls(project: Project, stacks: PrStack[]): PrStack[] {
    if (!this.#deps.openPulls || stacks.every((stack) => stack.members.every((member) => member.pr != null))) return stacks
    const open = this.#deps.openPulls(project)
    return stacks.map((stack) => ({
      ...stack,
      members: stack.members.map((member) => {
        if (member.pr != null) return member
        const key = `${project.id}#${member.branch}`
        const pr = open.get(member.branch)?.number ?? this.#found.get(key) ?? null
        if (pr != null) this.#found.set(key, pr)
        return { ...member, pr }
      }),
    }))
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
