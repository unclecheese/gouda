import { existsSync } from 'node:fs'
import { HttpError } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { DockerChanged, DockerContainerSummary } from '../contract.ts'
import { DockerCli, DockerCliError } from './cli.ts'
import { DockerService } from './docker-service.ts'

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
      const docker = new DockerService(cli, (scopes) => ctx.events.publish('docker:changed', { scopes } satisfies DockerChanged))
      ctx.onClose(() => docker.dispose())

      const { app } = ctx
      app.get('/v1/docker/info', async (c) => c.json(await docker.info()))
      app.get('/v1/docker/containers', async (c) => c.json(await run(async () => withMissingDirs(await docker.containers()))))
    },
  }
}
