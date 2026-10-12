import { git, initRepo } from '@gouda/server/test/repos.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { ServerPlugin } from '@gouda/server/service.ts'
import { githubPlugin, type GitHubPlugin, type GitHubPluginOptions } from '../src/server/plugin.ts'
import { stubGitHub } from './stub-github.ts'

export type StubGitHub = Awaited<ReturnType<typeof stubGitHub>>

/** A service with the github plugin pointed at a fresh stub, connected as octocat, on a moving clock. */
export async function bootGitHub(options: {
  /** Further plugins, or a function of the github plugin for those that use its handles. */
  plugins?: ServerPlugin[] | ((github: GitHubPlugin) => ServerPlugin[])
  github?: GitHubPluginOptions
  dataDir?: string
  env?: NodeJS.ProcessEnv
  stub?: StubGitHub
} = {}) {
  const gh = options.stub ?? await stubGitHub()
  const clock = { now: 1_000_000 }
  const github = githubPlugin({ apiBase: gh.base, webBase: gh.base, clientId: 'client-xyz', syncIntervalMs: 0, now: () => clock.now, ...options.github })
  const svc: TestService = await bootService({
    dataDir: options.dataDir,
    ...(options.env ? { env: options.env } : {}),
    plugins: [github, ...(typeof options.plugins === 'function' ? options.plugins(github) : options.plugins ?? [])],
  })
  await connectGitHub(svc, gh)
  return {
    svc,
    gh,
    clock,
    async close() {
      await svc.close()
      await gh.close()
    },
  }
}

/** Connects the service's github plugin to the stub as octocat, through the device flow. */
export async function connectGitHub(svc: TestService, gh: StubGitHub) {
  const start = await svc.post('/v1/github/device/start', {})
  gh.state.tokenResponses.push({ access_token: 'gho_test', scope: 'repo' })
  await svc.post('/v1/github/device/poll', { deviceCode: start.body.deviceCode })
}

/** A project whose origin is acme/widgets. */
export async function widgetsProject(svc: TestService) {
  const repo = await initRepo()
  git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git')
  return { repo, project: await addProject(svc, repo) }
}

export const PR = '/v1/github/repos/acme/widgets/pulls'

export const graphqlCalls = (gh: StubGitHub) => gh.state.requests.filter((r) => r.path === '/graphql')
