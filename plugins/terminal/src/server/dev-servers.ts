import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { WorkflowRunChanged, WorkflowRunStatus } from '@gouda/plugin-workflows/contract.ts'
import { isLive } from '@gouda/protocol/domain.ts'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { runShell } from '@gouda/server/exec.ts'
import { conflict } from '@gouda/server/http.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import type { WorktreeStore } from '@gouda/server/worktrees.ts'
import type { DevServerSettings, DevServerStatus } from '../contract.ts'
import type { DevServerStore } from './dev-server-store.ts'
import { pickPort, portIsFree } from './ports.ts'
import type { Terminals } from './terminals.ts'
import { joinPath, leadingSlash } from './url-path.ts'

/**
 * Who asked for a dev server. A person's ask adopts it, so nothing that started it automatically stops it. A run is
 * any run in a tree; the server belongs to the run at the top.
 */
export type DevServerBy = { kind: 'user' } | { kind: 'run'; runId: string } | { kind: 'agent'; sessionId: string }

export const STOP_GRACE_MS = 5_000
export const MAX_DEV_SERVERS = 6
const POLL_MS = 250
const PROBE_TIMEOUT_MS = 2_000
const DETECT_WINDOW = 8_192
const URL_COMMAND_TIMEOUT_MS = 15_000
/** How long after a URL command fails it runs again, as one that asks the server, or Docker, can't answer until it's up. */
const URL_COMMAND_RETRY_MS = 1_000
const ERROR_TAIL_LINES = 20
const EXITED_CLEANLY = ' Its command is the server, so it has to keep running: one that starts the server in the background and exits can follow its logs after.'
const ENDED: ReadonlySet<WorkflowRunStatus> = new Set(['done', 'completed-with-failures', 'failed', 'safety-rail', 'cancelled'])
const STOPS: ReadonlySet<WorkflowRunStatus> = new Set(['done', 'cancelled'])

// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z]|[=>78])/g
const LOOPBACK_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+[^\s'"<>]*/

/** PTY output as plain text: no escape codes, and plain newlines. */
export const plainText = (text: string): string => text.replace(ANSI, '').replace(/\r\n?/g, '\n')

/** The last `lines` lines of `text`, without trailing blank lines. */
export const tailOf = (text: string, lines: number): string => text.trimEnd().split('\n').slice(-lines).join('\n')

/** The first loopback URL in a server's output, rewritten to 127.0.0.1, without a bare trailing slash. */
export function detectUrl(output: string): string | null {
  const match = LOOPBACK_URL.exec(plainText(output))
  if (!match) return null
  const url = new URL(match[0])
  url.hostname = '127.0.0.1'
  return url.pathname === '/' && !url.search ? url.origin : url.href
}

/**
 * Any HTTP response below 500 means the server is up. A certificate of the server's own, as a local https server has,
 * is taken as it is, since this only asks whether something answers.
 */
function answers(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const target = new URL(url)
    const answered = (res: { statusCode?: number; resume(): void }) => {
      res.resume()
      resolve((res.statusCode ?? 500) < 500)
    }
    const req = target.protocol === 'https:'
      ? httpsRequest(target, { rejectUnauthorized: false, timeout: PROBE_TIMEOUT_MS }, answered)
      : httpRequest(target, { timeout: PROBE_TIMEOUT_MS }, answered)
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
    req.end()
  })
}

const stopped = (worktreeId: string): DevServerStatus => ({ worktreeId, state: 'stopped', url: null, port: null, terminalId: null, exitCode: null, error: null, tail: null })

type Entry = {
  status: DevServerStatus
  /** Bumped by each start and stop, so a start that's been overtaken gives up. */
  generation: number
  by: DevServerBy | null
  adopted: boolean
  /** The live root runs that have asked for it since it started. */
  runs: Set<string>
  /** When it was last asked for, on a clock that only counts up, for choosing which to stop at the cap. */
  usedAt: number
  starting: Promise<DevServerStatus> | null
  stopping: Promise<void> | null
}

export type DevServersDeps = {
  terminals: Terminals
  store: DevServerStore
  worktrees: WorktreeStore
  events: EventBus
  /** What a URL command runs with, scrubbed of secrets as the server's own command is. */
  env: NodeJS.ProcessEnv
  processes?: ProcessRegistry
  graceMs?: number
  isFree?: (port: number) => Promise<boolean>
}

/**
 * Each worktree's dev server: the project's command, run in an unlisted terminal on the worktree's own port, and
 * ready once it answers. States go out on `dev-server:changed`.
 */
export class DevServers {
  readonly #entries = new Map<string, Entry>()
  /** The root of each child run heard of, so a child's ask belongs to its tree. */
  readonly #roots = new Map<string, string>()
  readonly #deps: DevServersDeps
  readonly #graceMs: number
  #clock = 0
  #allocating: Promise<unknown> = Promise.resolve()

  constructor(deps: DevServersDeps) {
    this.#deps = deps
    this.#graceMs = deps.graceMs ?? STOP_GRACE_MS
  }

  status(worktreeId: string): DevServerStatus {
    return this.#entries.get(worktreeId)?.status ?? stopped(worktreeId)
  }

  /** Every server that isn't stopped, whichever worktree it's in. */
  live(): DevServerStatus[] {
    return [...this.#entries.values()].map((entry) => entry.status).filter((status) => status.state !== 'stopped')
  }

  /** Whether the worktree's project has a dev server command. */
  configured(worktreeId: string): boolean {
    return this.#deps.store.settings(this.#deps.worktrees.get(worktreeId).projectId).command.trim() !== ''
  }

  /** Who started the running server, and whether a person has since adopted it. Null while it's stopped. */
  owner(worktreeId: string): { by: DevServerBy; adopted: boolean } | null {
    const entry = this.#entries.get(worktreeId)
    return entry?.by && entry.status.state !== 'stopped' ? { by: entry.by, adopted: entry.adopted } : null
  }

  /**
   * The worktree's server, started if it isn't running, and resolved once it's ready or has failed. A start
   * already under way is joined rather than repeated. Refuses when the project has no command or the worktree is
   * archived or still being created.
   */
  async ensure(worktreeId: string, options: { by: DevServerBy }): Promise<DevServerStatus> {
    const entry = this.#entry(worktreeId)
    const by = options.by.kind === 'run' ? { kind: 'run' as const, runId: this.#roots.get(options.by.runId) ?? options.by.runId } : options.by
    entry.usedAt = ++this.#clock
    if (by.kind === 'user') entry.adopted = true
    if (entry.stopping) await entry.stopping
    if (by.kind === 'run') entry.runs.add(by.runId)
    if (entry.starting) return entry.starting
    if (entry.status.state === 'ready') return entry.status
    const starting = this.#start(worktreeId, entry, by).finally(() => {
      if (entry.starting === starting) entry.starting = null
    })
    entry.starting = starting
    return starting
  }

  /** Marks the server as the person's, so nothing that started it automatically stops it. */
  adopt(worktreeId: string): void {
    const entry = this.#entries.get(worktreeId)
    if (!entry) return
    entry.adopted = true
    entry.usedAt = ++this.#clock
  }

  /**
   * Hears a run change. A root run that ends done or cancelled stops the server it started, unless a person adopted
   * it or another live run asked for it, which then owns it. One that fails keeps it, so a retry finds it running.
   */
  runChanged(change: WorkflowRunChanged): void {
    const { runId, rootRunId, status } = change
    if (runId !== rootRunId) {
      this.#roots.set(runId, rootRunId)
      return
    }
    const startedBy = (entry: Entry) => entry.by?.kind === 'run' && entry.by.runId === rootRunId
    if (!ENDED.has(status)) {
      for (const entry of this.#entries.values()) if (startedBy(entry) && entry.status.state !== 'stopped') entry.runs.add(rootRunId)
      return
    }
    for (const [child, root] of this.#roots) if (root === rootRunId) this.#roots.delete(child)
    for (const [worktreeId, entry] of this.#entries) {
      entry.runs.delete(rootRunId)
      if (!startedBy(entry) || entry.adopted || !STOPS.has(status)) continue
      const next = entry.runs.values().next().value
      if (next) entry.by = { kind: 'run', runId: next }
      else void this.stop(worktreeId)
    }
  }

  /** Stops the server's whole process group and forgets its output. */
  async stop(worktreeId: string): Promise<DevServerStatus> {
    const entry = this.#entries.get(worktreeId)
    if (!entry) return stopped(worktreeId)
    if (entry.status.state === 'stopped' && !entry.starting) return entry.status
    entry.generation++
    const terminalId = entry.status.terminalId
    const stopping = (async () => {
      if (terminalId) await this.#release(terminalId)
      entry.by = null
      entry.adopted = false
      entry.runs.clear()
      this.#set(entry, stopped(worktreeId))
    })().finally(() => {
      if (entry.stopping === stopping) entry.stopping = null
    })
    entry.stopping = stopping
    await stopping
    return entry.status
  }

  /**
   * Stops the server and starts it again, still whoever's it was, or `options.by`'s when it wasn't running. A
   * person restarting it adopts it.
   */
  async restart(worktreeId: string, options: { by: DevServerBy }): Promise<DevServerStatus> {
    const owner = this.owner(worktreeId)
    await this.stop(worktreeId)
    if (owner?.adopted || options.by.kind === 'user') this.adopt(worktreeId)
    return this.ensure(worktreeId, { by: owner?.by ?? options.by })
  }

  /** The last `lines` lines of the server's output as plain text. Empty when it isn't running and hasn't failed. */
  logs(worktreeId: string, lines = 100): string {
    const entry = this.#entries.get(worktreeId)
    if (entry) entry.usedAt = ++this.#clock
    const terminalId = entry?.status.terminalId
    const output = terminalId ? this.#deps.terminals.output(terminalId) : null
    return output ? tailOf(plainText(output), lines) : ''
  }

  async close(): Promise<void> {
    await Promise.all([...this.#entries.keys()].map((id) => this.stop(id)))
  }

  #entry(worktreeId: string): Entry {
    let entry = this.#entries.get(worktreeId)
    if (!entry) {
      entry = { status: stopped(worktreeId), generation: 0, by: null, adopted: false, runs: new Set(), usedAt: 0, starting: null, stopping: null }
      this.#entries.set(worktreeId, entry)
    }
    return entry
  }

  #set(entry: Entry, status: DevServerStatus): void {
    entry.status = status
    this.#deps.events.publish('dev-server:changed', status)
  }

  async #release(terminalId: string): Promise<void> {
    await this.#deps.terminals.terminate(terminalId, this.#graceMs)
    this.#deps.terminals.close(terminalId)
  }

  async #start(worktreeId: string, entry: Entry, by: DevServerBy): Promise<DevServerStatus> {
    const { terminals, store, worktrees } = this.#deps
    const worktree = worktrees.get(worktreeId)
    if (!isLive(worktree)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
    const settings = store.settings(worktree.projectId)
    if (!settings.command.trim()) throw conflict('no_dev_server', 'This project has no dev server command. Set one in Project settings.')
    const generation = ++entry.generation
    const current = () => entry.generation === generation
    await this.#makeRoom(worktreeId)
    if (!current()) return entry.status
    entry.by = by
    const leftover = entry.status.terminalId
    if (leftover) await this.#release(leftover)
    const allocated = await this.#allocate(worktreeId)
    if (!current()) return entry.status
    if (allocated == null) return this.#fail(entry, { ...stopped(worktreeId), state: 'failed', error: 'Every port from 41000 to 41999 is taken.' })

    const port = String(allocated)
    const terminal = terminals.create(worktreeId, worktree.path, {
      command: settings.command.replaceAll('{port}', port),
      unlisted: true,
      title: 'dev server',
      env: { PORT: port, GOUDA_DEV_PORT: port },
    })
    const known = this.#knownUrl(settings, allocated)
    this.#set(entry, { worktreeId, state: 'starting', url: known, port: portOf(known, allocated), terminalId: terminal.id, exitCode: null, error: null, tail: null })

    // Written by the terminal's callbacks, so kept in an object the loop below reads afresh each time round.
    const heard = {
      exited: false, exitCode: null as number | null, signal: null as NodeJS.Signals | null, output: '', url: null as string | null, urlError: null as string | null,
    }
    const ended = () => (heard.signal ? `was killed (${heard.signal})` : `exited with code ${heard.exitCode}`)
    terminals.watch(terminal.id, {
      data: (text) => {
        if (settings.urlMode !== 'detect' || heard.url) return
        heard.output = (heard.output + text).slice(-DETECT_WINDOW)
        heard.url = detectUrl(heard.output)
      },
      exit: (code, signal) => {
        heard.exited = true
        heard.exitCode = signal ? null : code
        heard.signal = signal
        if (!current() || entry.status.state !== 'ready') return
        this.#set(entry, { ...entry.status, state: 'crashed', exitCode: heard.exitCode, error: `The dev server ${ended()}.`, tail: this.#tail(terminal.id) })
        // What it started may outlive it.
        void terminals.terminate(terminal.id, this.#graceMs)
      },
    })

    const deadline = Date.now() + settings.readyTimeoutSeconds * 1000
    const failed = async (message: string) => {
      const exitCode = heard.exitCode
      await terminals.terminate(terminal.id, this.#graceMs)
      if (!current()) return entry.status
      return this.#fail(entry, { ...entry.status, state: 'failed', exitCode, error: message, tail: this.#tail(terminal.id) })
    }
    let askedAt = 0
    for (;;) {
      if (!current()) return entry.status
      if (heard.exited) return failed(`The dev server ${ended()} before it was ready.${heard.exitCode === 0 ? EXITED_CLEANLY : ''}`)
      if (Date.now() >= deadline) {
        return failed(`The dev server wasn't ready within ${settings.readyTimeoutSeconds}s.${heard.urlError ? ` Its URL command ${heard.urlError}` : ''}`)
      }
      if (settings.urlMode === 'command' && !heard.url && Date.now() - askedAt >= URL_COMMAND_RETRY_MS) {
        askedAt = Date.now()
        const found = await this.#urlFromCommand(settings.urlCommand, worktree.path, port)
        if (!current()) return entry.status
        heard.url = 'url' in found ? found.url : null
        heard.urlError = 'url' in found ? null : found.error
      }
      const url = known ?? heard.url
      if (url && !entry.status.url) this.#set(entry, { ...entry.status, url, port: portOf(url, allocated) })
      if (url && (await answers(joinPath(url, settings.readyPath || '/'))) && !heard.exited) break
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
    if (!current()) return entry.status
    this.#set(entry, { ...entry.status, state: 'ready' })
    return entry.status
  }

  /** Picks the worktree's port and records it, one pick at a time, so two starts never take the same one. */
  #allocate(worktreeId: string): Promise<number | null> {
    const { store } = this.#deps
    const allocating = this.#allocating.then(async () => {
      const held = store.heldPorts(worktreeId)
      for (;;) {
        const port = await pickPort(worktreeId, store.port(worktreeId), held, this.#deps.isFree ?? portIsFree)
        if (port == null || store.writePort(worktreeId, port)) return port
        held.add(port)
      }
    })
    this.#allocating = allocating.catch(() => {})
    return allocating
  }

  /**
   * Below the cap, nothing. At it, stops the least recently used server that no live run is asking for and no view
   * has open, and refuses when every one is in use. Counted before any wait, so starts at the same moment queue up.
   */
  async #makeRoom(worktreeId: string): Promise<void> {
    const live = [...this.#entries.entries()].filter(([id, entry]) =>
      id !== worktreeId && !entry.stopping && (entry.starting || entry.status.state === 'starting' || entry.status.state === 'ready'))
    if (live.length < MAX_DEV_SERVERS) return
    const idle = live
      .filter(([, entry]) => entry.runs.size === 0 && !(entry.status.terminalId && this.#deps.terminals.viewed(entry.status.terminalId)))
      .sort(([, a], [, b]) => a.usedAt - b.usedAt)
    if (idle.length <= live.length - MAX_DEV_SERVERS) {
      throw conflict('dev_servers_busy', `${MAX_DEV_SERVERS} dev servers are already running, and each one is in use. Stop one, then try again.`)
    }
    await Promise.all(idle.slice(0, live.length - MAX_DEV_SERVERS + 1).map(([id]) => this.stop(id)))
  }

  /**
   * The last line a URL command prints, run in the worktree with the port in `PORT`, `GOUDA_DEV_PORT` and `{port}` as
   * the server's command is, or what went wrong, said to follow "Its URL command".
   */
  async #urlFromCommand(command: string, cwd: string, port: string): Promise<{ url: string } | { error: string }> {
    const result = await runShell(command.replaceAll('{port}', port), {
      cwd,
      env: { ...scrubbedEnv(this.#deps.env), PORT: port, GOUDA_DEV_PORT: port },
      timeoutMs: URL_COMMAND_TIMEOUT_MS,
      processes: this.#deps.processes,
    })
    if (result.timedOut) return { error: `took longer than ${URL_COMMAND_TIMEOUT_MS / 1000}s.` }
    if (result.code !== 0) {
      const said = tailOf(plainText(result.stderr), 3).replace(/\n/g, ' ')
      return { error: said ? `exited with code ${result.code}: ${said}` : `exited with code ${result.code}.` }
    }
    const line = plainText(result.stdout).split('\n').map((l) => l.trim()).filter(Boolean).at(-1)
    if (!line) return { error: 'printed nothing.' }
    if (!/^https?:\/\/\S+$/.test(line)) return { error: `printed “${line}”, which isn't an http or https URL.` }
    return { url: line }
  }

  /** The URL before the server has said anything: Gouda's port with the path, or the fixed URL. Null in detect and command mode. */
  #knownUrl(settings: DevServerSettings, port: number): string | null {
    if (settings.urlMode === 'fixed') return settings.url
    if (settings.urlMode === 'detect' || settings.urlMode === 'command') return null
    return `http://127.0.0.1:${port}${leadingSlash(settings.url)}`
  }

  #fail(entry: Entry, status: DevServerStatus): DevServerStatus {
    entry.by = null
    this.#set(entry, status)
    return status
  }

  /** The end of the server's output, for a failure or crash. */
  #tail(terminalId: string): string | null {
    const output = this.#deps.terminals.output(terminalId)
    return (output && tailOf(plainText(output), ERROR_TAIL_LINES)) || null
  }
}

/** The port in `url`, or Gouda's when the URL doesn't name one. */
function portOf(url: string | null, allocated: number): number {
  if (!url) return allocated
  try {
    return Number(new URL(url).port) || allocated
  } catch {
    return allocated
  }
}
