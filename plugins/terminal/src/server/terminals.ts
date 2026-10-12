import { randomUUID } from 'node:crypto'
import { constants } from 'node:os'
import { basename } from 'node:path'
import type { IPty } from 'node-pty'
import type { WebSocket } from 'ws'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { GRACE_MS, terminateGroup, terminateTree, track, type ProcessRegistry, type Tracking } from '@gouda/server/processes.ts'
import type { Terminal, TerminalInput, TerminalNotice } from '../contract.ts'
import { pty } from './pty.ts'

const SCROLLBACK_BYTES = 512 * 1024

type Live = {
  terminal: Terminal
  listed: boolean
  proc: IPty | null
  /** The process group's id, kept after the shell exits for whatever it left running. */
  pid: number
  /** The registry's hold on the group, kept after the shell exits for whatever it left running. */
  tracking: Tracking
  scrollback: Buffer[]
  size: number
  clients: Set<WebSocket>
  watchers: Set<TerminalWatcher>
  exitCode: number | null
}

/** What a plugin running its own terminal hears: its output as it arrives, and its exit, with the signal that ended it if one did. */
export type TerminalWatcher = { data?(text: string): void; exit?(code: number, signal: NodeJS.Signals | null): void }

export class Terminals {
  readonly #live = new Map<string, Live>()
  readonly #events: EventBus
  readonly #env: NodeJS.ProcessEnv
  readonly #shell: string
  readonly #processes: ProcessRegistry | null
  readonly #ending = new Set<Promise<void>>()

  constructor(deps: { events: EventBus; env: NodeJS.ProcessEnv; shell?: string; processes?: ProcessRegistry }) {
    this.#events = deps.events
    this.#env = scrubbedEnv(deps.env)
    this.#shell = deps.shell ?? deps.env.SHELL ?? '/bin/zsh'
    this.#processes = deps.processes ?? null
  }

  list(worktreeId?: string): Terminal[] {
    return [...this.#live.values()].filter((l) => l.listed).map((l) => l.terminal).filter((t) => !worktreeId || t.worktreeId === worktreeId)
  }

  has(id: string): boolean {
    return this.#live.has(id)
  }

  /**
   * A login shell, or with `command`, a login shell running just that command, with `args` as its
   * positional parameters (`$1` onwards). An unlisted terminal is left out of `list`, for plugins that
   * show it themselves. `env` joins the scrubbed environment.
   */
  create(
    worktreeId: string,
    cwd: string,
    options: { cols?: number; rows?: number; command?: string; args?: string[]; title?: string; unlisted?: boolean; env?: Record<string, string> },
  ): Terminal {
    const name = basename(this.#shell)
    const terminal: Terminal = { id: randomUUID(), worktreeId, title: options.title || name, exited: false, createdAt: Date.now() }
    const args = options.command ? ['-l', '-c', options.command, ...(options.args?.length ? [name, ...options.args] : [])] : ['-l']
    const proc = pty().spawn(this.#shell, args, {
      name: 'xterm-256color',
      cols: clamp(options.cols, 80),
      rows: clamp(options.rows, 24),
      cwd,
      env: { ...this.#env, ...options.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Gouda' },
    })
    // node-pty starts each terminal in its own session, so its pid is also its process group's id.
    const tracking = track(this.#processes, proc.pid)
    const live: Live = { terminal, listed: !options.unlisted, proc, pid: proc.pid, tracking, scrollback: [], size: 0, clients: new Set(), watchers: new Set(), exitCode: null }
    this.#live.set(terminal.id, live)
    proc.onData((data) => {
      const chunk = Buffer.from(data)
      live.scrollback.push(chunk)
      live.size += chunk.length
      while (live.size > SCROLLBACK_BYTES && live.scrollback.length > 1) live.size -= live.scrollback.shift()!.length
      for (const ws of live.clients) if (ws.readyState === ws.OPEN) ws.send(chunk, { binary: true })
      for (const watcher of live.watchers) watcher.data?.(data)
    })
    proc.onExit(({ exitCode, signal }) => {
      live.proc = null
      live.exitCode = exitCode
      live.terminal = { ...live.terminal, exited: true }
      this.#notify(live, { type: 'exit', code: exitCode })
      for (const watcher of live.watchers) watcher.exit?.(exitCode, signalName(signal))
      this.#changed(worktreeId)
    })
    this.#changed(worktreeId)
    return terminal
  }

  attach(id: string, ws: WebSocket): void {
    const live = this.#live.get(id)
    if (!live) return ws.close(4404, 'No such terminal.')
    if (live.size) ws.send(Buffer.concat(live.scrollback), { binary: true })
    if (live.exitCode != null) ws.send(JSON.stringify({ type: 'exit', code: live.exitCode } satisfies TerminalNotice))
    live.clients.add(ws)
    ws.on('close', () => live.clients.delete(ws))
    ws.on('message', (data, binary) => {
      if (binary) return
      let message: TerminalInput
      try {
        message = JSON.parse(String(data))
      } catch {
        return
      }
      if (message.type === 'input' && typeof message.data === 'string') live.proc?.write(message.data)
      else if (message.type === 'resize') this.resize(id, message.cols, message.rows)
    })
  }

  /** Listens to the terminal's output and exit until the returned function is called. */
  watch(id: string, watcher: TerminalWatcher): () => void {
    const live = this.#live.get(id)
    if (!live) return () => {}
    live.watchers.add(watcher)
    return () => live.watchers.delete(watcher)
  }

  /** Whether anyone has the terminal open in a view. */
  viewed(id: string): boolean {
    return (this.#live.get(id)?.clients.size ?? 0) > 0
  }

  /** Everything still in the terminal's scrollback, or null when there's no such terminal. */
  output(id: string): string | null {
    const live = this.#live.get(id)
    return live ? Buffer.concat(live.scrollback).toString() : null
  }

  /**
   * Stops the terminal's whole process group, so what its command started goes too: SIGTERM, then SIGKILL for
   * whatever is still there after `graceMs`. The terminal stays, exited, with its scrollback, until it's closed.
   */
  async terminate(id: string, graceMs: number): Promise<void> {
    const pid = this.#live.get(id)?.pid
    if (pid != null) await terminateGroup(pid, graceMs)
  }

  resize(id: string, cols: number, rows: number): void {
    this.#live.get(id)?.proc?.resize(clamp(cols, 80), clamp(rows, 24))
  }

  /** Closes the terminal and ends what its shell started; the jobs that outlive a hangup go after the grace. */
  close(id: string): boolean {
    const live = this.#live.get(id)
    if (!live) return false
    this.#live.delete(id)
    void this.#kill(live)
    this.#changed(live.terminal.worktreeId)
    return true
  }

  async closeWorktree(worktreeId: string): Promise<void> {
    const closing = [...this.#live.values()].filter((live) => live.terminal.worktreeId === worktreeId)
    for (const live of closing) this.#live.delete(live.terminal.id)
    await Promise.all(closing.map((live) => this.#kill(live)))
    if (closing.length) this.#changed(worktreeId)
  }

  async shutdown(): Promise<void> {
    const closing = [...this.#live.values()]
    this.#live.clear()
    for (const live of closing) void this.#kill(live)
    await Promise.all(this.#ending)
  }

  /**
   * Hangs up the shell's process group and each group its jobs moved into, then SIGTERMs and SIGKILLs them the way
   * `terminate` does, since a `nohup`ed job or one that traps SIGHUP outlives the shell. Whatever the registry last saw
   * of them goes after, which is all that can be found of the jobs of a shell that has already exited.
   */
  #kill(live: Live): Promise<void> {
    const proc = live.proc
    live.proc = null
    if (proc && live.exitCode == null) this.#notify(live, { type: 'exit', code: -1 })
    for (const ws of live.clients) ws.close(1000)
    live.clients.clear()
    live.watchers.clear()
    const ending = (proc ? terminateTree(live.pid, this.#processes?.graceMs ?? GRACE_MS) : Promise.resolve())
      .then(() => live.tracking.stop())
      .finally(() => this.#ending.delete(ending))
    this.#ending.add(ending)
    return ending
  }

  #notify(live: Live, notice: TerminalNotice): void {
    for (const ws of live.clients) if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(notice))
  }

  #changed(worktreeId: string): void {
    this.#events.publish('terminals:changed', { worktreeId })
  }
}

function signalName(signal: number | undefined): NodeJS.Signals | null {
  if (!signal) return null
  return (Object.entries(constants.signals).find(([, number]) => number === signal)?.[0] as NodeJS.Signals | undefined) ?? null
}

function clamp(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n >= 2 && n <= 1000 ? n : fallback
}
