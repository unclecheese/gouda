import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { WebSocketServer, type WebSocket } from 'ws'
import { isLive, type RemotesChanged } from '@gouda/protocol/domain.ts'
import type { Health } from '@gouda/protocol/health.ts'
import type { QuitConcerns } from '@gouda/protocol/quit.ts'
import { lockDataDir } from './data-lock.ts'
import { EventBus } from './events.ts'
import { openDatabase, type Database } from './db.ts'
import { HttpError, notFound } from './http.ts'
import { KeepAwake, type KeepAwakeSpawn } from './keep-awake.ts'
import { CHILDREN_FILE, ProcessRegistry } from './processes.ts'
import { CLOSER_TIMEOUT_MS } from './shutdown.ts'
import { SettingsStore } from './settings.ts'
import { Git } from './git.ts'
import { findIcon, iconDataUrl } from './project-icons.ts'
import { ProjectStore } from './projects.ts'
import { WorktreeStore } from './worktrees.ts'
import { GitStatusObserver } from './git-status.ts'
import { CLEAN_UP_IDLE_MS, SWEEP_IDLE_MS, WorktreeOps, type ArchiveHook, type ProjectHook, type WorktreeHook } from './worktree-ops.ts'

export type ServiceContext = {
  app: Hono
  db: Database
  settings: SettingsStore
  git: Git
  projects: ProjectStore
  worktrees: WorktreeStore
  gitStatus: GitStatusObserver
  worktreeOps: WorktreeOps
  events: EventBus
  /** Detached children's process groups, stopped when the service closes. */
  processes: ProcessRegistry
  dataDir: string
  dataKey: string
  env: NodeJS.ProcessEnv
  /** Where the service listens, such as `http://127.0.0.1:4317`. Throws until it is listening. */
  baseUrl(): string
  onClose(fn: () => void | Promise<void>): void
  onArchive(hook: ArchiveHook): void
  onDelete(hook: WorktreeHook): void
  onRemoveProject(hook: ProjectHook): void
  /** Serves authenticated WebSocket connections whose path matches `pattern`. */
  onSocket(pattern: RegExp, handler: SocketHandler): void
  /** Adds what quitting would stop, which `GET /v1/quit-concerns` gathers from every plugin. */
  onQuitConcerns(source: QuitConcernsSource): void
  /** Keeps the Mac awake while `working` says so, asking it again whenever one of `channels` is published. */
  keepAwakeWhile(working: () => boolean, channels: string[]): void
}

export type QuitConcernsSource = () => Partial<QuitConcerns> | Promise<Partial<QuitConcerns>>

export type SocketHandler = (ws: WebSocket, match: RegExpExecArray, url: URL) => void

export type ServerPlugin = {
  id: string
  init(ctx: ServiceContext): void | Promise<void>
}

export type ServiceOptions = {
  dataDir: string
  dataKey: string
  env: NodeJS.ProcessEnv
  plugins?: ServerPlugin[]
  token?: string
  /** Spawns `caffeinate` while runs or sessions are working. Without it, the service never keeps the Mac awake. */
  keepAwake?: KeepAwakeSpawn
  /** How long a child's process group gets after SIGTERM before SIGKILL when the service closes, for tests. */
  killGraceMs?: number
  /** How often the children's processes are mirrored to children.json, for tests. */
  childSnapshotMs?: number
  /** How long a worktree's create, post-create or remove command may run, for tests. */
  scriptTimeoutMs?: number
  /** How long each plugin's close step may take before shutdown moves on to the next, for tests. */
  closerTimeoutMs?: number
}

export const VERSION = '0.1.0'

const SWEEP_FIRST_MS = 60_000
const SWEEP_EVERY_MS = 6 * 60 * 60_000

const tokensMatch = (a: string, b: string): boolean => {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Runs one close step, logging it rather than throwing when it fails or outlasts `ms`. */
async function closeStep(fn: () => void | Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`A shutdown step took longer than ${ms}ms.`)), ms)
  })
  try {
    await Promise.race([(async () => fn())(), timeout])
  } catch (error) {
    console.error('A shutdown step failed:', error)
  } finally {
    clearTimeout(timer)
  }
}

export function createService(options: ServiceOptions) {
  mkdirSync(options.dataDir, { recursive: true })
  const lock = lockDataDir(options.dataDir)
  const token = options.token ?? randomBytes(32).toString('hex')
  const events = new EventBus()
  const processes = new ProcessRegistry({ file: join(options.dataDir, CHILDREN_FILE), graceMs: options.killGraceMs, snapshotMs: options.childSnapshotMs })
  const killChildren = () => processes.killAllNow()
  process.on('exit', killChildren)
  const db = openDatabase(options.dataDir)
  const closers: Array<() => void | Promise<void>> = []
  const sockets: Array<{ pattern: RegExp; handler: SocketHandler }> = []
  const quitConcerns: QuitConcernsSource[] = []
  const app = new Hono()
  let closed = false

  app.use('/v1/*', cors({ origin: (origin) => origin, allowHeaders: ['authorization', 'content-type'], allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }))
  app.use('/v1/*', async (c, next) => {
    if (c.req.method === 'OPTIONS') return next()
    const header = c.req.header('authorization') ?? ''
    const presented = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!tokensMatch(presented, token)) return c.json({ error: 'unauthorized' }, 401)
    return next()
  })
  app.use('/v1/*', async (c, next) => {
    if (closed) return c.json({ error: 'shutting_down', message: 'The service is shutting down.' }, 503)
    return next()
  })
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ ...error.details, error: error.code, message: error.message }, error.status)
    console.error(error)
    return c.json({ error: 'internal', message: error instanceof Error ? error.message : String(error) }, 500)
  })

  const settings = new SettingsStore(db, events)
  const keepAwake = new KeepAwake({ spawn: options.keepAwake, enabled: () => settings.get().keepAwake !== false, events })
  app.get('/v1/settings', (c) => c.json(settings.get()))
  app.patch('/v1/settings', async (c) => c.json(settings.patch(await c.req.json())))

  const git = new Git(options.env)
  const worktrees = new WorktreeStore(db, events)
  const projects = new ProjectStore({ db, events, git, worktrees })
  app.get('/v1/projects', (c) => c.json(projects.list()))
  app.post('/v1/projects', async (c) => c.json(await projects.add(await c.req.json()), 201))
  app.post('/v1/projects/order', async (c) => {
    projects.reorder((await c.req.json()).ids)
    return c.body(null, 204)
  })
  // Remote config is shared by every worktree of the project, so each one's status is read again.
  const remotesChanged = (projectId: string) => {
    events.publish('git:remotes', { projectId } satisfies RemotesChanged)
    for (const worktree of worktrees.list(projectId).filter(isLive)) void gitStatus.refresh(worktree, { force: true })
  }
  // A new base remote reorders the branch picker and moves what rebases and merges take in.
  app.patch('/v1/projects/:id', async (c) => {
    const before = projects.get(c.req.param('id')).baseRemote
    const project = await projects.update(c.req.param('id'), await c.req.json())
    if (project.baseRemote !== before) remotesChanged(project.id)
    return c.json(project)
  })
  app.get('/v1/projects/:id/remotes', async (c) => c.json(await projects.remotes(c.req.param('id'))))
  app.post('/v1/projects/:id/remotes/refresh', async (c) => c.json(await projects.refreshRemotes(c.req.param('id'))))
  app.post('/v1/projects/:id/remotes', async (c) => {
    const remotes = await projects.addRemote(c.req.param('id'), await c.req.json())
    remotesChanged(c.req.param('id'))
    return c.json(remotes, 201)
  })
  app.delete('/v1/projects/:id/remotes/:name', async (c) => {
    const remotes = await projects.removeRemote(c.req.param('id'), c.req.param('name'))
    remotesChanged(c.req.param('id'))
    return c.json(remotes)
  })
  app.get('/v1/projects/:id/icon', async (c) => {
    const project = projects.get(c.req.param('id'))
    const where = { home: options.env.HOME || homedir(), dataDir: options.dataDir }
    const dataUrl = project.iconPath ? await iconDataUrl(project.repoPath, project.iconPath, where) : null
    if (!dataUrl) throw notFound('Icon')
    return c.json({ dataUrl })
  })
  app.get('/v1/projects/:id/icon-suggestion', async (c) => c.json({ path: await findIcon(projects.get(c.req.param('id')).repoPath) }))
  let stopping = false
  const iconScan = projects.scanIcons(() => stopping)
  const githubReread = projects.rereadGitHubRepos(() => stopping)
  closers.push(async () => {
    stopping = true
    await Promise.all([iconScan, githubReread])
  })
  app.delete('/v1/projects/:id', async (c) => {
    await worktreeOps.removeProject(c.req.param('id'))
    return c.body(null, 204)
  })
  app.get('/v1/worktrees', (c) => c.json(worktrees.list(c.req.query('projectId'))))
  const gitStatus = new GitStatusObserver({ git, events, worktrees })
  closers.push(() => gitStatus.close())
  app.get('/v1/worktrees/:id/status', async (c) => c.json(await gitStatus.status(c.req.param('id'))))
  app.get('/v1/git/status', async (c) => c.json(await gitStatus.all()))
  const worktreeOps = new WorktreeOps({ git, projects, worktrees, settings, processes, env: options.env, scriptTimeoutMs: options.scriptTimeoutMs })
  const sweep = () => {
    if (settings.get().sweepMergedWorktrees !== false) worktreeOps.sweep(SWEEP_IDLE_MS).catch((error) => console.error('Sweeping merged worktrees failed:', error))
  }
  const firstSweep = setTimeout(sweep, SWEEP_FIRST_MS).unref()
  const sweeps = setInterval(sweep, SWEEP_EVERY_MS).unref()
  closers.push(() => {
    clearTimeout(firstSweep)
    clearInterval(sweeps)
    return worktreeOps.drain()
  })
  app.post('/v1/worktrees/sweep', async (c) => c.json(await worktreeOps.sweep(CLEAN_UP_IDLE_MS)))
  app.get('/v1/projects/:id/worktree-choices', async (c) => c.json(await worktreeOps.choices(c.req.param('id'))))
  app.post('/v1/projects/:id/worktrees', async (c) => c.json(await worktreeOps.create(c.req.param('id'), await c.req.json()), 201))
  app.post('/v1/worktrees/:id/archive', async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const request = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
    return c.json(await worktreeOps.archive(c.req.param('id'), { force: request.force === true, request }))
  })
  app.post('/v1/worktrees/:id/restore', async (c) => c.json(await worktreeOps.restore(c.req.param('id'))))
  app.delete('/v1/worktrees/:id', async (c) => {
    await worktreeOps.delete(c.req.param('id'))
    return c.body(null, 204)
  })

  app.get('/v1/health', (c) => c.json({ ok: true, version: VERSION, dataDir: options.dataDir } satisfies Health))
  app.get('/v1/quit-concerns', async (c) => {
    const concerns: QuitConcerns = { sessions: [], runs: [], schedules: 0 }
    for (const part of await Promise.all(quitConcerns.map((source) => source()))) {
      concerns.sessions.push(...(part.sessions ?? []))
      concerns.runs.push(...(part.runs ?? []))
      concerns.schedules += part.schedules ?? 0
    }
    return c.json(concerns)
  })

  const ctx: ServiceContext = {
    app,
    db,
    settings,
    git,
    projects,
    worktrees,
    gitStatus,
    worktreeOps,
    events,
    processes,
    dataDir: options.dataDir,
    dataKey: options.dataKey,
    env: options.env,
    baseUrl: () => {
      if (!baseUrl) throw new Error('The service is not listening yet.')
      return baseUrl
    },
    onClose: (fn) => void closers.push(fn),
    onArchive: (hook) => worktreeOps.onArchive(hook),
    onDelete: (hook) => worktreeOps.onDelete(hook),
    onRemoveProject: (hook) => worktreeOps.onRemoveProject(hook),
    onSocket: (pattern, handler) => void sockets.push({ pattern, handler }),
    onQuitConcerns: (source) => void quitConcerns.push(source),
    keepAwakeWhile: (working, channels) => keepAwake.add(working, channels),
  }
  // A crashed service's children go before plugins start, so a step recovery re-queues never runs alongside its last attempt.
  const ready = (async () => {
    await processes.sweep()
    await worktreeOps.keepProjectFolders()
    for (const plugin of options.plugins ?? []) await plugin.init(ctx)
    keepAwake.update()
  })()

  let server: Server | null = null
  let baseUrl: string | null = null
  let wss: WebSocketServer | null = null

  return {
    app,
    ctx,
    events,
    db,
    async listen(port: number): Promise<{ port: number; token: string }> {
      await ready
      server = await new Promise<Server>((resolve) => {
        const s = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => resolve(s as Server)) as Server
      })
      wss = new WebSocketServer({ noServer: true })
      server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (!tokensMatch(url.searchParams.get('token') ?? '', token)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        if (closed) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        if (url.pathname === '/v1/events') {
          wss!.handleUpgrade(req, socket, head, (ws) => {
            const unsubscribe = events.subscribe((channel, payload) => {
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ channel, payload }))
            })
            ws.on('close', unsubscribe)
          })
          return
        }
        for (const { pattern, handler } of sockets) {
          const match = pattern.exec(url.pathname)
          if (match) {
            wss!.handleUpgrade(req, socket, head, (ws) => handler(ws, match, url))
            return
          }
        }
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        socket.destroy()
      })
      const { port: bound } = server.address() as AddressInfo
      baseUrl = `http://127.0.0.1:${bound}`
      return { port: bound, token }
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      keepAwake.close()
      for (const fn of closers.reverse()) await closeStep(fn, options.closerTimeoutMs ?? CLOSER_TIMEOUT_MS)
      await processes.killAll()
      process.off('exit', killChildren)
      for (const client of wss?.clients ?? []) client.terminate()
      wss?.close()
      const stopped = new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
      server?.closeAllConnections?.()
      await stopped
      db.close()
      lock.release()
    },
  }
}

export type Service = ReturnType<typeof createService>
