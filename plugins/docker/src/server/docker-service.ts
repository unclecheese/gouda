import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { BUILTIN_NETWORKS, DOCKER_SCOPES, type DockerContainerSummary, type DockerImage, type DockerInfo, type DockerNetwork, type DockerScope, type DockerVolume } from '../contract.ts'
import { DockerCliError, type DockerCli } from './cli.ts'
import { eventScope, parseImagesOutput, parseJsonLines, parseNetworksOutput, parsePsOutput, parseVolumesOutput } from './parse.ts'

const INFO_TTL_MS = 10_000
/** A backstop: the events watcher invalidates lists as soon as something changes. */
const LIST_TTL_MS = 5_000
const CHANGED_DEBOUNCE_MS = 300
const EVENTS_BACKOFF_MAX_MS = 60_000
/** Bounds concurrent log and stats readers, to protect the local daemon. */
const MAX_STREAMS = 32

type VersionJson = { Client?: { Context?: string }; Server?: { Version?: string } }

/**
 * Docker inventory, cached in memory and never persisted. A long-lived `docker events` watcher
 * invalidates the cache and reports which scopes changed, so nothing has to poll the daemon.
 */
export class DockerService {
  readonly #cli: DockerCli
  readonly #changed: (scopes: DockerScope[]) => void
  #info: { at: number; value: DockerInfo } | null = null
  #pendingInfo: Promise<DockerInfo> | null = null
  readonly #lists = new Map<DockerScope, { at: number; data: unknown }>()
  readonly #pending = new Map<DockerScope, Promise<unknown>>()
  #events: ChildProcessWithoutNullStreams | null = null
  #backoffMs = 1_000
  #restartTimer: ReturnType<typeof setTimeout> | null = null
  readonly #dirty = new Set<DockerScope>()
  #changedTimer: ReturnType<typeof setTimeout> | null = null
  #disposed = false
  readonly #streams = new Set<() => void>()

  constructor(cli: DockerCli, changed: (scopes: DockerScope[]) => void) {
    this.#cli = cli
    this.#changed = changed
  }

  get cli(): DockerCli {
    return this.#cli
  }

  info(): Promise<DockerInfo> {
    const cached = this.#info
    if (cached && Date.now() - cached.at < INFO_TTL_MS) return Promise.resolve(cached.value)
    if (this.#pendingInfo) return this.#pendingInfo
    const pending: Promise<DockerInfo> = this.#loadInfo().then((value) => {
      if (!this.#disposed && this.#pendingInfo === pending) {
        this.#info = { at: Date.now(), value }
        if (value.available) this.#watch()
      }
      return value
    }).finally(() => {
      if (this.#pendingInfo === pending) this.#pendingInfo = null
    })
    this.#pendingInfo = pending
    return pending
  }

  async #loadInfo(): Promise<DockerInfo> {
    try {
      const parsed = JSON.parse(await this.#cli.run(['version', '--format', '{{json .}}'], { timeout: 5_000 })) as VersionJson
      return { available: true, version: parsed.Server?.Version ?? 'unknown', context: parsed.Client?.Context ?? null }
    } catch (error) {
      const e = error instanceof DockerCliError ? error : new DockerCliError('failed', String(error))
      return { available: false, reason: e.kind === 'not_installed' ? 'not_installed' : 'daemon_down', detail: e.message }
    }
  }

  containers(): Promise<DockerContainerSummary[]> {
    return this.cached('containers', async () => parsePsOutput(await this.#cli.run(['ps', '-a', '--format', '{{json .}}'])))
  }

  images(): Promise<DockerImage[]> {
    return this.cached('images', async () => parseImagesOutput(await this.#cli.run(['images', '--format', '{{json .}}'])))
  }

  volumes(): Promise<DockerVolume[]> {
    return this.cached('volumes', async () => parseVolumesOutput(await this.#cli.run(['volume', 'ls', '--format', '{{json .}}'])))
  }

  networks(): Promise<DockerNetwork[]> {
    return this.cached('networks', async () => parseNetworksOutput(await this.#cli.run(['network', 'ls', '--format', '{{json .}}'])))
  }

  /** How many objects `docker <kind> prune -f` would remove: dangling images, unused anonymous volumes, unused custom networks. */
  async unused(kind: 'images' | 'volumes' | 'networks'): Promise<number> {
    const json = ['--format', '{{json .}}']
    if (kind === 'images') return parseImagesOutput(await this.#cli.run(['images', '-f', 'dangling=true', ...json])).length
    if (kind === 'volumes') return parseVolumesOutput(await this.#cli.run(['volume', 'ls', '-f', 'dangling=true', '-f', 'label=com.docker.volume.anonymous', ...json])).length
    return parseNetworksOutput(await this.#cli.run(['network', 'ls', '-f', 'dangling=true', ...json])).filter((n) => !BUILTIN_NETWORKS.has(n.name)).length
  }

  /** Mutations dirty the cache straight away; the watcher confirms shortly after, but may lag. */
  invalidate(scope: DockerScope): void {
    this.#lists.delete(scope)
    this.#pending.delete(scope)
  }

  cached<T>(scope: DockerScope, load: () => Promise<T>): Promise<T> {
    const hit = this.#lists.get(scope)
    if (hit && Date.now() - hit.at < LIST_TTL_MS) return Promise.resolve(hit.data as T)
    const inflight = this.#pending.get(scope)
    if (inflight) return inflight as Promise<T>
    this.#watch()
    const pending: Promise<T> = load().then((data) => {
      if (!this.#disposed && this.#pending.get(scope) === pending) this.#lists.set(scope, { at: Date.now(), data })
      return data
    }).finally(() => {
      if (this.#pending.get(scope) === pending) this.#pending.delete(scope)
    })
    this.#pending.set(scope, pending)
    return pending
  }

  #watch(): void {
    if (this.#disposed || this.#events || this.#restartTimer) return
    let child: ChildProcessWithoutNullStreams
    try {
      child = this.#cli.spawn(['events', '--format', '{{json .}}'])
    } catch {
      return this.#scheduleRestart()
    }
    this.#events = child
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.#disposed || this.#events !== child) return
      this.#backoffMs = 1_000
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of parseJsonLines<unknown>(lines.join('\n'))) {
        const scope = eventScope(line)
        if (scope) this.#markDirty(scope)
      }
    })
    child.stderr.on('data', () => {})
    const retire = () => {
      if (this.#events !== child) return
      const wasUp = this.#info?.value.available === true
      this.#events = null
      this.#info = null
      this.#pendingInfo = null
      if (wasUp) for (const scope of DOCKER_SCOPES) this.#markDirty(scope)
      this.#scheduleRestart()
    }
    child.on('error', retire)
    child.on('close', retire)
  }

  #scheduleRestart(): void {
    if (this.#disposed || this.#restartTimer) return
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null
      this.#watch()
    }, this.#backoffMs)
    this.#backoffMs = Math.min(this.#backoffMs * 2, EVENTS_BACKOFF_MAX_MS)
  }

  #markDirty(scope: DockerScope): void {
    this.invalidate(scope)
    this.#dirty.add(scope)
    if (this.#changedTimer) return
    this.#changedTimer = setTimeout(() => {
      this.#changedTimer = null
      const scopes = [...this.#dirty]
      this.#dirty.clear()
      if (!this.#disposed && scopes.length) this.#changed(scopes)
    }, CHANGED_DEBOUNCE_MS)
  }

  /** One child per stream, killed on stop(). `onEnd` fires once when the child ends by itself. */
  openStream(kind: 'logs' | 'stats', ref: string, onLine: (line: string) => void, onEnd: () => void): { stop(): void } {
    if (this.#disposed || this.#streams.size >= MAX_STREAMS) return rejected(onEnd)
    const args = kind === 'logs' ? ['logs', '--tail', '300', '--follow', '--timestamps', ref] : ['stats', '--format', '{{json .}}', ref]
    let child: ChildProcessWithoutNullStreams
    try {
      child = this.#cli.spawn(args)
    } catch {
      return rejected(onEnd)
    }
    let stopped = false
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      this.#streams.delete(stop)
      if (!stopped) onEnd()
    }
    const stop = () => {
      if (settled) return
      stopped = true
      settle()
      try {
        child.kill('SIGKILL')
      } catch {}
    }
    this.#streams.add(stop)
    let buffer = ''
    const emit = (chunk: Buffer) => {
      if (settled) return
      if (kind === 'logs') return onLine(chunk.toString('utf8'))
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) onLine(line)
    }
    child.stdout.on('data', emit)
    child.stderr.on('data', emit)
    child.on('error', settle)
    child.on('close', settle)
    return { stop }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#restartTimer) clearTimeout(this.#restartTimer)
    if (this.#changedTimer) clearTimeout(this.#changedTimer)
    const events = this.#events
    this.#events = null
    try {
      events?.kill('SIGKILL')
    } catch {}
    for (const stop of this.#streams) stop()
    this.#lists.clear()
    this.#pending.clear()
  }
}

function rejected(onEnd: () => void): { stop(): void } {
  let stopped = false
  queueMicrotask(() => {
    if (!stopped) onEnd()
  })
  return { stop: () => void (stopped = true) }
}
