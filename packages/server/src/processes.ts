import { execFile } from 'node:child_process'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

export const CHILDREN_FILE = 'children.json'
export const GRACE_MS = 2_000
// A login shell hands a lone command its process once its profile has run, which changes the command line ps shows.
const SETTLE_MS = 5_000

/** A detached child's process group, with its leader's start time and command line as `ps` reads them. */
type Leader = { pgid: number; started: string; command: string }

type Tracked = { pgid: number; leader: Leader | null; settle: ReturnType<typeof setTimeout> | null }

const signalGroup = (pgid: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(-pgid, signal)
    return true
  } catch {
    return false
  }
}

const gone = async (pgid: number, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms
  while (signalGroup(pgid, 0)) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

/** Stops a whole process group: SIGTERM, then SIGKILL for whatever is still there after `graceMs`. */
export async function terminateGroup(pgid: number, graceMs: number): Promise<void> {
  if (signalGroup(pgid, 'SIGTERM') && !(await gone(pgid, graceMs)) && signalGroup(pgid, 'SIGKILL')) await gone(pgid, 1_000)
}

/** The process groups of everything `pid` started, however far down, read from `ps` while they're still its descendants. */
function descendantGroups(pid: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], (error, stdout) => {
      if (error) return resolve([])
      const children = new Map<number, Array<{ pid: number; pgid: number }>>()
      for (const line of stdout.split('\n')) {
        const [child, parent, pgid] = line.trim().split(/\s+/).map(Number)
        if (!child || !parent || !pgid) continue
        children.set(parent, [...(children.get(parent) ?? []), { pid: child, pgid }])
      }
      const groups = new Set<number>()
      const queue = [pid]
      for (let next = queue.shift(); next != null; next = queue.shift()) {
        for (const child of children.get(next) ?? []) {
          groups.add(child.pgid)
          queue.push(child.pid)
        }
      }
      resolve([...groups])
    })
  })
}

/**
 * Stops the process group `leader` leads and every group its descendants moved into, such as a shell's jobs:
 * SIGHUP, then SIGTERM, then SIGKILL for whatever is still there after `graceMs`.
 */
export async function terminateTree(leader: number, graceMs: number): Promise<void> {
  const groups = new Set([leader, ...(await descendantGroups(leader))])
  for (const pgid of groups) signalGroup(pgid, 'SIGHUP')
  await Promise.all([...groups].map((pgid) => terminateGroup(pgid, graceMs)))
}

/** The process's group, start time and command line, or null when there's no such process. */
function identify(pid: number): Promise<Leader | null> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-ww', '-o', 'pgid=,lstart=,command=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => {
      // lstart is five words, such as `Mon Oct 12 16:59:32 2026`.
      const match = error ? null : /^\s*(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*?)\s*$/.exec(stdout)
      resolve(match ? { pgid: Number(match[1]), started: match[2]!.replace(/\s+/g, ' '), command: match[3]! } : null)
    })
  })
}

const read = (path: string): Leader[] => {
  try {
    const entries = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return Array.isArray(entries)
      ? entries.filter((e): e is Leader => typeof e?.pgid === 'number' && typeof e.started === 'string' && typeof e.command === 'string')
      : []
  } catch {
    return []
  }
}

/**
 * The service's detached children, each the leader of its own process group, so the groups that Tauri's stop doesn't
 * reach are stopped at shutdown too. Mirrored to `file` for the next start to sweep after a crash.
 */
export class ProcessRegistry {
  readonly #file: string | null
  readonly #graceMs: number
  readonly #settleMs: number
  readonly #tracked = new Set<Tracked>()
  readonly #leftover: Leader[]

  constructor(options: { file?: string; graceMs?: number; settleMs?: number } = {}) {
    this.#file = options.file ?? null
    this.#graceMs = options.graceMs ?? GRACE_MS
    this.#settleMs = options.settleMs ?? SETTLE_MS
    this.#leftover = this.#file ? read(this.#file) : []
  }

  /** How long a stopping group gets after SIGTERM before SIGKILL. */
  get graceMs(): number {
    return this.#graceMs
  }

  /** Tracks the process group `pid` leads until the returned function is called. */
  add(pid: number | undefined): () => void {
    if (!pid) return () => {}
    const tracked: Tracked = { pgid: pid, leader: null, settle: null }
    this.#tracked.add(tracked)
    // Read again once it has settled, keeping the start time it was first seen with, so a reused pid isn't taken for it.
    const look = async () => {
      const leader = await identify(pid)
      if (!leader || leader.pgid !== pid || !this.#tracked.has(tracked)) return
      if (tracked.leader && tracked.leader.started !== leader.started) return
      tracked.leader = leader
      this.#save()
    }
    void look()
    tracked.settle = setTimeout(() => void look(), this.#settleMs)
    tracked.settle.unref()
    return () => {
      if (tracked.settle) clearTimeout(tracked.settle)
      if (this.#tracked.delete(tracked) && tracked.leader) this.#save()
    }
  }

  /**
   * Stops the groups the last service left in the file that are still led by the same process: same start time and
   * command line, so a pid the system has since given to something else is left alone.
   */
  async sweep(): Promise<void> {
    await Promise.all(this.#leftover.map(async (entry) => {
      const now = await identify(entry.pgid)
      if (now?.pgid === entry.pgid && now.started === entry.started && now.command === entry.command) await terminateGroup(entry.pgid, this.#graceMs)
    }))
    this.#leftover.length = 0
    this.#save()
  }

  /** Stops every group still tracked, waiting out the grace before SIGKILL. */
  async killAll(): Promise<void> {
    const groups = [...this.#tracked]
    this.#forget()
    await Promise.all(groups.map((tracked) => terminateGroup(tracked.pgid, this.#graceMs)))
    this.#save()
  }

  /** SIGKILLs every group still tracked, for a process that's exiting and can't wait. */
  killAllNow(): void {
    for (const tracked of this.#tracked) signalGroup(tracked.pgid, 'SIGKILL')
    this.#forget()
  }

  #forget(): void {
    for (const tracked of this.#tracked) if (tracked.settle) clearTimeout(tracked.settle)
    this.#tracked.clear()
  }

  #save(): void {
    if (!this.#file) return
    const entries = [...this.#leftover, ...[...this.#tracked].flatMap((tracked) => (tracked.leader ? [tracked.leader] : []))]
    const temp = `${this.#file}.tmp`
    // The mirror is only a backstop for a crash, so a data folder that's gone doesn't stop the service.
    try {
      writeFileSync(temp, JSON.stringify(entries))
      renameSync(temp, this.#file)
    } catch {}
  }
}
