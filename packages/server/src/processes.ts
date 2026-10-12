import { execFile, execFileSync } from 'node:child_process'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

export const CHILDREN_FILE = 'children.json'
export const GRACE_MS = 2_000
// How often the mirror catches up with what each child has started since, for the next start to sweep after a crash.
const SNAPSHOT_MS = 10_000

/** A process as `ps` reads it: its group, start time and command line, which together tell it from a later one on the same pid. */
type Proc = { pid: number; pgid: number; started: string; command: string }

type Row = Proc & { ppid: number }

/**
 * A registered group. `started` is its leader's start time once seen; `members` is what was last found of the group and
 * the processes it started, or null until the leader is seen leading its group.
 */
type Tracked = { pgid: number; started: string | null; members: Proc[] | null }

const PS_ARGS = ['-axww', '-o', 'pid=,ppid=,pgid=,lstart=,command=']
const PS_OPTIONS = { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 }

const parse = (stdout: string): Row[] =>
  stdout.split('\n').flatMap((line) => {
    // lstart is five words, such as `Mon Oct 12 16:59:32 2026`.
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*?)\s*$/.exec(line)
    if (!match) return []
    return [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), started: match[4]!.replace(/\s+/g, ' '), command: match[5]! }]
  })

/** Every process on the Mac, or none when `ps` fails. */
function processTable(): Promise<Row[]> {
  return new Promise((resolve) => {
    execFile('/bin/ps', PS_ARGS, PS_OPTIONS, (error, stdout) => resolve(error ? [] : parse(stdout)))
  })
}

function processTableNow(): Row[] {
  try {
    return parse(execFileSync('/bin/ps', PS_ARGS, { ...PS_OPTIONS, encoding: 'utf8' }))
  } catch {
    return []
  }
}

/** `seeds` and every process sharing a group with them or descended from them, however far down. */
function closure(table: Row[], seeds: Row[]): Proc[] {
  const found = new Map(seeds.map((row) => [row.pid, row]))
  const groups = new Set(seeds.map((row) => row.pgid))
  for (let grew = true; grew;) {
    grew = false
    for (const row of table) {
      if (found.has(row.pid) || !(groups.has(row.pgid) || found.has(row.ppid))) continue
      found.set(row.pid, row)
      groups.add(row.pgid)
      grew = true
    }
  }
  return [...found.values()].map(({ pid, pgid, started, command }) => ({ pid, pgid, started, command }))
}

/** The rows that are still the processes `procs` recorded: same pid, start time and command line. */
const still = (table: Row[], procs: Proc[]): Row[] =>
  table.filter((row) => procs.some((p) => p.pid === row.pid && p.started === row.started && p.command === row.command))

const signalGroup = (pgid: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(-pgid, signal)
    return true
  } catch {
    return false
  }
}

const signalProcess = (pid: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

const until = async (done: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms
  while (!done()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

const gone = (pgid: number, ms: number): Promise<boolean> => until(() => !signalGroup(pgid, 0), ms)

/** Stops a whole process group: SIGTERM, then SIGKILL for whatever is still there after `graceMs`. */
export async function terminateGroup(pgid: number, graceMs: number): Promise<void> {
  if (signalGroup(pgid, 'SIGTERM') && !(await gone(pgid, graceMs)) && signalGroup(pgid, 'SIGKILL')) await gone(pgid, 1_000)
}

/** Stops each process on its own: SIGTERM, then SIGKILL for those still the same process after `graceMs`. */
async function terminateEach(procs: Proc[], graceMs: number): Promise<void> {
  for (const p of procs) signalProcess(p.pid, 'SIGTERM')
  if (await until(() => !procs.some((p) => signalProcess(p.pid, 0)), graceMs)) return
  const stubborn = still(await processTable(), procs)
  for (const row of stubborn) signalProcess(row.pid, 'SIGKILL')
  await until(() => !stubborn.some((row) => signalProcess(row.pid, 0)), 1_000)
}

/**
 * Stops the processes `procs` recorded that are still running. A live leader takes its whole group with it; the rest go
 * one by one, so a group whose leader has gone is reached only through the members it was seen with.
 */
async function terminateProcs(procs: Proc[], graceMs: number): Promise<void> {
  if (!procs.length) return
  const live = still(await processTable(), procs)
  const leaders = live.filter((row) => row.pid === row.pgid)
  const rest = live.filter((row) => !leaders.some((leader) => leader.pgid === row.pgid))
  await Promise.all([...leaders.map((leader) => terminateGroup(leader.pgid, graceMs)), rest.length ? terminateEach(rest, graceMs) : null])
}

/** The process groups of everything `pid` started, however far down, read from `ps` while they're still its descendants. */
async function descendantGroups(pid: number): Promise<number[]> {
  const table = await processTable()
  const groups = new Set<number>()
  const queue = [pid]
  for (let next = queue.shift(); next != null; next = queue.shift()) {
    for (const row of table) {
      if (row.ppid !== next) continue
      groups.add(row.pgid)
      queue.push(row.pid)
    }
  }
  return [...groups]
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

/** A child's process group as the registry tracks it. */
export type Tracking = {
  /** Stops tracking the group, once nothing is left of it. */
  release(): void
  /** Ends what is left of the group, and what it started, by the processes last seen in it, then stops tracking it. */
  stop(): Promise<void>
}

/** Tracks the group `pid` leads in `processes`; without a registry, stopping it signals its group. */
export function track(processes: ProcessRegistry | null | undefined, pid: number | undefined): Tracking {
  if (processes) return processes.add(pid)
  return { release: () => {}, stop: async () => void (pid && (await terminateGroup(pid, GRACE_MS))) }
}

const read = (path: string): Proc[] => {
  try {
    const entries = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return Array.isArray(entries)
      ? entries.filter((e): e is Proc => typeof e?.pid === 'number' && typeof e.pgid === 'number' && typeof e.started === 'string' && typeof e.command === 'string')
      : []
  } catch {
    return []
  }
}

/**
 * The service's detached children, each the leader of its own process group, so the groups that Tauri's stop doesn't
 * reach are stopped at shutdown too. Every process in those groups, and every one they started, is mirrored to `file`
 * on spawn and every `snapshotMs` after, for the next start to sweep after a crash: a hangup can take a leader and
 * leave the rest of its group, or its jobs in groups of their own, running.
 */
export class ProcessRegistry {
  readonly #file: string | null
  readonly #graceMs: number
  readonly #snapshotMs: number
  readonly #tracked = new Set<Tracked>()
  readonly #leftover: Proc[]
  #snapshots: Promise<void> = Promise.resolve()
  #timer: ReturnType<typeof setInterval> | null = null
  #saved = ''
  #closing = false

  constructor(options: { file?: string; graceMs?: number; snapshotMs?: number } = {}) {
    this.#file = options.file ?? null
    this.#graceMs = options.graceMs ?? GRACE_MS
    this.#snapshotMs = options.snapshotMs ?? SNAPSHOT_MS
    this.#leftover = this.#file ? read(this.#file) : []
  }

  /** How long a stopping group gets after SIGTERM before SIGKILL. */
  get graceMs(): number {
    return this.#graceMs
  }

  /** Tracks the process group `pid` leads, and what it starts, until it is released or stopped. */
  add(pid: number | undefined): Tracking {
    if (!pid) return { release: () => {}, stop: async () => {} }
    // A timer can still spawn while the service closes; once everything is being stopped, so is anything new.
    if (this.#closing) {
      const stopped = terminateGroup(pid, this.#graceMs)
      return { release: () => {}, stop: () => stopped }
    }
    const tracked: Tracked = { pgid: pid, started: null, members: null }
    this.#tracked.add(tracked)
    if (!this.#timer) {
      this.#timer = setInterval(() => void this.#snapshot(), this.#snapshotMs)
      this.#timer.unref()
    }
    void this.#snapshot()
    return {
      release: () => this.#untrack(tracked),
      stop: async () => {
        if (!this.#tracked.has(tracked)) return
        await this.#snapshot()
        await this.#end(tracked)
      },
    }
  }

  /**
   * Stops what the last service left in the file that is still the same process: same start time and command line, so
   * a pid the system has since given to something else is left alone. The file keeps them until they're stopped.
   */
  async sweep(): Promise<void> {
    await terminateProcs(this.#leftover, this.#graceMs)
    this.#leftover.length = 0
    this.#save()
  }

  /** Stops every group still tracked, and what it started, waiting out the grace before SIGKILL. */
  async killAll(): Promise<void> {
    this.#closing = true
    await this.#snapshot()
    await Promise.all([...this.#tracked].map((tracked) => this.#end(tracked)))
  }

  /** SIGKILLs every group still tracked, and what it started, for a process that's exiting and can't wait. */
  killAllNow(): void {
    const table = processTableNow()
    const live = still(table, this.#all())
    const unseen = new Set([...this.#tracked].filter((tracked) => !tracked.members).map((tracked) => tracked.pgid))
    for (const row of table) if (row.pid === row.pgid && unseen.has(row.pid)) live.push(row)
    for (const row of live) {
      if (row.pid === row.pgid) signalGroup(row.pgid, 'SIGKILL')
      else signalProcess(row.pid, 'SIGKILL')
    }
    for (const tracked of this.#tracked) this.#untrack(tracked)
  }

  async #end(tracked: Tracked): Promise<void> {
    await terminateProcs(tracked.members ?? [], this.#graceMs)
    this.#untrack(tracked)
  }

  #untrack(tracked: Tracked): void {
    if (!this.#tracked.delete(tracked)) return
    if (!this.#tracked.size && this.#timer) {
      clearInterval(this.#timer)
      this.#timer = null
    }
    this.#save()
  }

  #snapshot(): Promise<void> {
    this.#snapshots = this.#snapshots.then(async () => {
      if (!this.#tracked.size) return
      // Only the groups added before `ps` ran can be looked for in what it read.
      const tracking = [...this.#tracked]
      const table = await processTable()
      if (!table.length) return
      for (const tracked of tracking) tracked.members = follow(tracked, table)
      this.#save()
    })
    return this.#snapshots
  }

  #all(): Proc[] {
    return [...this.#tracked].flatMap((tracked) => tracked.members ?? [])
  }

  #save(): void {
    if (!this.#file) return
    const entries = new Map<number, Proc>()
    for (const entry of [...this.#leftover, ...this.#all()]) entries.set(entry.pid, entry)
    const json = JSON.stringify([...entries.values()])
    if (json === this.#saved) return
    const temp = `${this.#file}.tmp`
    // The mirror is only a backstop for a crash, so a data folder that's gone doesn't stop the service.
    try {
      writeFileSync(temp, json)
      renameSync(temp, this.#file)
      this.#saved = json
    } catch {}
  }
}

/**
 * What is left of a tracked group: its processes, the ones last seen in it that are still running whatever command
 * they've since become, and everything sharing a group with them or started by them. Until its last process exits a
 * group's pgid can't be reused, so a group whose leader has gone is still the one tracked; once a pid leads another
 * group, only the processes seen before are followed.
 */
function follow(tracked: Tracked, table: Row[]): Proc[] | null {
  const leader = table.find((row) => row.pid === tracked.pgid)
  if (!tracked.members) {
    if (!leader || (tracked.started != null && leader.started !== tracked.started)) return []
    tracked.started = leader.started
    if (leader.pgid !== leader.pid) return null
  }
  const seen = tracked.members ?? []
  const ours = tracked.started != null && (!leader || leader.started === tracked.started)
  return closure(table, table.filter((row) => (ours && row.pgid === tracked.pgid) || seen.some((p) => p.pid === row.pid && p.started === row.started)))
}
