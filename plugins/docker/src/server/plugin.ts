import { existsSync } from 'node:fs'
import { badRequest, HttpError } from '@gouda/server/http.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import { pty } from '@gouda/plugin-terminal/server/pty.ts'
import { BUILTIN_NETWORKS, DOCKER_COMPOSE_ACTIONS, DOCKER_CONTAINER_ACTIONS, DOCKER_PRUNE_KINDS, EXEC_SHELL, isActive, isDockerRef, type DockerPruneKind, type DockerWorktreeSummary, type DockerChanged, type DockerComposeAction, type DockerContainerAction, type DockerContainerSummary } from '../contract.ts'
import { DockerCli, DockerCliError } from './cli.ts'
import { DockerService } from './docker-service.ts'
import { containerBelongsToWorktree } from './matcher.ts'
import { parseInspectOutput, parsePsOutput } from './parse.ts'
import { SharedStreams } from './shared-streams.ts'
import { serveSocket } from './socket.ts'

export type DockerPluginOptions = {
  /** The docker executable, for tests. By default it's found on the login shell's PATH. */
  docker?: string
}

/** Maps CLI failures onto HTTP: unknown refs 404, state conflicts 409, anything else 422 with the stderr tail. */
export function toHttpError(error: unknown): never {
  if (error instanceof DockerCliError) {
    if (error.kind === 'not_installed' || error.kind === 'daemon_down') throw new HttpError(409, 'docker_unavailable', error.message)
    if (/no such (container|image|volume|network|object)/i.test(error.stderr)) throw new HttpError(404, 'docker_not_found', error.message)
    if (/(conflict|in use|is running|paused|not paused|already)/i.test(error.stderr)) throw new HttpError(409, 'docker_conflict', error.message)
    throw new HttpError(422, 'docker_failed', error.message)
  }
  throw error
}

const ref = (value: string): string => {
  if (!isDockerRef(value)) throw badRequest('bad_request', `${value} isn't a docker reference.`)
  return value
}

const body = async (req: { json(): Promise<unknown> }): Promise<Record<string, unknown>> => {
  const value = await req.json().catch(() => ({}))
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

const oneOf = <T extends string>(allowed: readonly T[], value: unknown): T => {
  if (!allowed.includes(value as T)) throw badRequest('bad_request', `Expected one of ${allowed.join(', ')}.`)
  return value as T
}

const run = <T>(work: () => Promise<T>): Promise<T> => work().catch(toHttpError)

/** One existsSync per distinct working dir: a stack whose worktree folder is gone is left over. */
function withMissingDirs(list: DockerContainerSummary[]): DockerContainerSummary[] {
  const missing = new Map<string, boolean>()
  return list.map((c) => {
    if (!c.composeWorkingDir) return c
    let gone = missing.get(c.composeWorkingDir)
    if (gone === undefined) missing.set(c.composeWorkingDir, (gone = !existsSync(c.composeWorkingDir)))
    return { ...c, workingDirMissing: gone }
  })
}

export function dockerPlugin(options: DockerPluginOptions = {}): ServerPlugin {
  return {
    id: 'docker',
    init(ctx) {
      const cli = new DockerCli({ binary: options.docker, env: ctx.env })
      const docker = new DockerService(cli, (scopes) => {
        ctx.events.publish('docker:changed', { scopes } satisfies DockerChanged)
        if (scopes.includes('containers')) void publishSummaries()
      })
      ctx.onClose(() => docker.dispose())

      const liveWorktrees = () => ctx.worktrees.list().filter((w) => w.archivedAt == null)
      const summaries = async (): Promise<DockerWorktreeSummary[]> => {
        const containers = await docker.containers().catch(() => null)
        if (!containers?.length) return []
        return liveWorktrees().flatMap((w) => {
          const linked = containers.filter((c) => containerBelongsToWorktree(c, w.path))
          return linked.length ? [{ worktreeId: w.id, running: linked.filter(isActive).length, total: linked.length }] : []
        })
      }
      // Null until the renderer first asks, so Docker is never polled for a renderer that hasn't shown it.
      let published: string | null = null
      const publishSummaries = async () => {
        if (published === null) return
        const next = await summaries()
        const text = JSON.stringify(next)
        if (text === published) return
        published = text
        ctx.events.publish('docker:summaries', next)
      }
      /**
       * Stops a worktree's stack: unpause paused containers, stop active ones, remove only compose
       * containers. Never volumes or networks, and never a project-wide `compose down`, since a project
       * name can be shared with stacks elsewhere. Ids are re-read in full, so a stale cache can't widen it.
       */
      const teardown = async (worktree: Worktree) => {
        const linked = parsePsOutput(await run(() => cli.run(['ps', '-a', '--no-trunc', '--format', '{{json .}}'])))
          .filter((c) => containerBelongsToWorktree(c, worktree.path))
        if (linked.some((c) => !/^[a-f0-9]{64}$/.test(c.id))) throw new HttpError(422, 'docker_invalid_container_id', 'Docker reported a container id Gouda will not act on.')
        try {
          for (const c of linked) {
            if (c.state === 'paused') await run(() => cli.run(['unpause', c.id], { timeout: 60_000 }))
            if (isActive(c)) await run(() => cli.run(['stop', c.id], { timeout: 60_000 }))
            if (c.composeProject) await run(() => cli.run(['rm', c.id], { timeout: 60_000 }))
          }
        } finally {
          docker.invalidate('containers')
        }
      }
      ctx.onArchive(async (worktree, request) => {
        if (request.stopContainers === true) await teardown(worktree)
      })

      const offWorktrees = ctx.events.subscribe((channel) => {
        if (channel === 'worktrees:changed') void publishSummaries()
      })
      ctx.onClose(offWorktrees)
      const streams = new SharedStreams(docker)
      const exec = (target: string, cols: number, rows: number) => {
        const file = cli.file()
        if (!file) throw new DockerCliError('not_installed', 'The docker command was not found on your PATH.')
        return pty().spawn(file, ['exec', '-it', target, 'sh', '-c', EXEC_SHELL], { name: 'xterm-256color', cols, rows, env: cli.env })
      }
      ctx.onSocket(/^\/v1\/docker\/socket$/, (ws) => serveSocket(ws, { streams, exec }))

      const { app } = ctx
      app.get('/v1/docker/info', async (c) => c.json(await docker.info()))
      app.get('/v1/docker/containers', async (c) => c.json(await run(async () => withMissingDirs(await docker.containers()))))
      app.get('/v1/docker/containers/:ref/inspect', async (c) => {
        const target = ref(c.req.param('ref'))
        const detail = parseInspectOutput(await run(() => cli.run(['inspect', target])))
        if (!detail) throw new HttpError(404, 'docker_not_found', `No such container: ${target}`)
        return c.json(detail)
      })
      app.post('/v1/docker/containers/:ref/action', async (c) => {
        const target = ref(c.req.param('ref'))
        const action = oneOf<DockerContainerAction>(DOCKER_CONTAINER_ACTIONS, (await body(c.req)).action)
        await run(() => cli.run([action, target], { timeout: 60_000 }))
        docker.invalidate('containers')
        return c.json({ ok: true })
      })
      app.post('/v1/docker/containers/:ref/remove', async (c) => {
        const target = ref(c.req.param('ref'))
        const force = (await body(c.req)).force === true
        await run(() => cli.run(force ? ['rm', '-f', target] : ['rm', target], { timeout: 60_000 }))
        docker.invalidate('containers')
        return c.json({ ok: true })
      })
      app.post('/v1/docker/compose/action', async (c) => {
        const input = await body(c.req)
        const project = ref(typeof input.project === 'string' ? input.project : '')
        const action = oneOf<DockerComposeAction>(DOCKER_COMPOSE_ACTIONS, input.action)
        await run(() => cli.run(['compose', '-p', project, action], { timeout: 180_000 }))
        docker.invalidate('containers')
        return c.json({ ok: true })
      })
      app.get('/v1/docker/summaries', async (c) => {
        const list = await summaries()
        published = JSON.stringify(list)
        return c.json(list)
      })
      app.get('/v1/worktrees/:id/containers', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        return c.json((await run(() => docker.containers())).filter((container) => containerBelongsToWorktree(container, worktree.path)))
      })
      app.post('/v1/worktrees/:id/containers/teardown', async (c) => {
        await teardown(ctx.worktrees.get(c.req.param('id')))
        return c.json({ ok: true })
      })
      app.get('/v1/docker/images', async (c) => c.json(await run(() => docker.images())))
      for (const kind of ['images', 'volumes', 'networks'] as const) {
        app.get(`/v1/docker/${kind}/unused`, async (c) => c.json({ count: await run(() => docker.unused(kind)) }))
      }
      app.post('/v1/docker/images/:ref/remove', async (c) => {
        const target = ref(c.req.param('ref'))
        const force = (await body(c.req)).force === true
        await run(() => cli.run(force ? ['rmi', '-f', target] : ['rmi', target], { timeout: 60_000 }))
        docker.invalidate('images')
        return c.json({ ok: true })
      })
      app.get('/v1/docker/volumes', async (c) => c.json(await run(() => docker.volumes())))
      app.post('/v1/docker/volumes/:ref/remove', async (c) => {
        const target = ref(c.req.param('ref'))
        const force = (await body(c.req)).force === true
        await run(() => cli.run(force ? ['volume', 'rm', '-f', target] : ['volume', 'rm', target], { timeout: 60_000 }))
        docker.invalidate('volumes')
        return c.json({ ok: true })
      })
      app.get('/v1/docker/networks', async (c) => c.json(await run(() => docker.networks())))
      app.post('/v1/docker/networks/:ref/remove', async (c) => {
        const target = ref(c.req.param('ref'))
        const matches = (await run(() => docker.networks())).filter((n) => n.name === target || n.id.startsWith(target) || target.startsWith(n.id))
        if (BUILTIN_NETWORKS.has(target) || matches.some((n) => BUILTIN_NETWORKS.has(n.name))) {
          throw badRequest('builtin_network', "Docker's built-in networks can't be removed.")
        }
        await run(() => cli.run(['network', 'rm', target], { timeout: 60_000 }))
        docker.invalidate('networks')
        return c.json({ ok: true })
      })
      app.post('/v1/docker/prune', async (c) => {
        const kind = oneOf<DockerPruneKind>(DOCKER_PRUNE_KINDS, (await body(c.req)).kind)
        const out = await run(() => cli.run([kind === 'builder' ? 'builder' : kind.replace(/s$/, ''), 'prune', '-f'], { timeout: 300_000 }))
        docker.invalidate(kind === 'builder' ? 'images' : kind)
        return c.json({ reclaimed: /total reclaimed space:\s*(.+)/i.exec(out)?.[1]?.trim() ?? '0B' })
      })
    },
  }
}
