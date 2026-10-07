import { writeFileSync } from 'node:fs'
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
