import { writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { databasePlugin, type DatabasePluginOptions } from '../src/server/plugin.ts'

/** The test process's environment without a DATABASE_URL, plus `extra`. */
export function testEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const { DATABASE_URL: _, ...env } = process.env
  return { ...env, ...extra }
}

export async function bootWithDatabase(env: Record<string, string> = {}, dataDir?: string, options: DatabasePluginOptions = {}): Promise<TestService> {
  return bootService({ plugins: [databasePlugin(options)], env: testEnv(env), dataDir })
}

export async function primaryWorktree(svc: TestService, repoPath?: string): Promise<{ project: Project; worktree: Worktree }> {
  const project = await addProject(svc, repoPath ?? await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { project, worktree }
}

export const writeEnvFile = (worktree: Worktree, text: string) => writeFileSync(join(worktree.path, '.env'), text)

/** A URL nothing listens on. */
export const DEAD_URL = 'postgres://postgres@127.0.0.1:1/postgres'

/** A server that answers every startup with Postgres's FATAL error `code`, as a real one does for a refused login or a missing database. */
export async function refusingPostgres(code: string, message: string): Promise<{ port: number; close(): Promise<void> }> {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${message}\0\0`)
  const head = Buffer.alloc(5)
  head.write('E')
  head.writeInt32BE(fields.length + 4, 1)
  const server = createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', () => socket.end(Buffer.concat([head, fields])))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
