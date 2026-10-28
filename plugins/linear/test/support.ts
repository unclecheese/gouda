import type { Project } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { bootWithAgents } from '@gouda/plugin-agents/test/support.ts'
import type { SourceConnection } from '@gouda/plugin-sources/contract.ts'
import { sourcesPlugin, type SourcesPluginOptions } from '@gouda/plugin-sources/server/plugin.ts'
import { linearSource } from '../src/server/source.ts'
import { stubLinear } from './stub-linear.ts'

export type StubLinear = Awaited<ReturnType<typeof stubLinear>>

/**
 * A service with the sources plugin and Linear pointed at a fresh stub, nothing connected yet. With
 * `agents`, Claude sessions run the fake agent, which keeps what it's sent in `agentState`, and get the
 * linked issues section and tools. Linked issues are only read again in the background given `refreshMs`.
 */
export async function bootLinear(options: { dataDir?: string; stub?: StubLinear; now?: () => number; agents?: boolean; refreshMs?: number } & Pick<SourcesPluginOptions, 'pullOf' | 'pullChannels'> = {}) {
  const linear = options.stub ?? await stubLinear()
  const sources = sourcesPlugin({ providers: [linearSource({ apiBase: linear.base })], now: options.now, refreshMs: options.refreshMs ?? 0, pullOf: options.pullOf, pullChannels: options.pullChannels })
  const { svc, agentState }: { svc: TestService; agentState: string | null } = options.agents
    ? await bootWithAgents({ dataDir: options.dataDir, plugins: [sources], sections: [sources.contextSection], tools: sources.agentTools })
    : { svc: await bootService({ dataDir: options.dataDir, plugins: [sources] }), agentState: null }
  return {
    svc,
    linear,
    agentState,
    async close() {
      await svc.close()
      if (!options.stub) await linear.close()
    },
  }
}

/** Connects a Linear workspace with `key`, which the stub must accept. */
export async function connectLinear(svc: TestService, key = 'lin_api_acme'): Promise<SourceConnection> {
  const res = await svc.post('/v1/sources/connections', { provider: 'linear', fields: { key } })
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  return res.body as SourceConnection
}

/** A project on a fresh repo, which maps nothing yet. */
export const linearProject = async (svc: TestService): Promise<Project> => addProject(svc, await initRepo())

/** Maps `project` to `scopes` of `conn`, beside whatever else it maps. */
export async function mapScopes(svc: TestService, project: Project, conn: SourceConnection, scopes: string[]): Promise<void> {
  const current = (await svc.get(`/v1/projects/${project.id}/sources`)).body as Array<{ connectionId: string; scopeId: string }>
  const res = await svc.put(`/v1/projects/${project.id}/sources`, { sources: [...current, ...scopes.map((scopeId) => ({ connectionId: conn.id, scopeId }))] })
  if (res.status !== 200) throw new Error(JSON.stringify(res.body))
}
