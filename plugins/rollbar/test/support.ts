import type { Project } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { bootWithAgents } from '@gouda/plugin-agents/test/support.ts'
import type { SourceConnection, SourceScope } from '@gouda/plugin-sources/contract.ts'
import { sourcesPlugin } from '@gouda/plugin-sources/server/plugin.ts'
import { rollbarSource } from '../src/server/source.ts'
import { TOKEN, webProject } from './fixtures.ts'
import { stubRollbar } from './stub-rollbar.ts'

export type StubRollbar = Awaited<ReturnType<typeof stubRollbar>>

/**
 * A service with the sources plugin and Rollbar pointed at a fresh stub whose `TOKEN` reads the `web`
 * project, nothing connected yet. With `agents`, Claude sessions run the fake agent and get the linked
 * issues section and tools.
 */
export async function bootRollbar(options: { dataDir?: string; stub?: StubRollbar; now?: () => number; agents?: boolean } = {}) {
  const rollbar = options.stub ?? await stubRollbar()
  if (!options.stub) rollbar.state.projects.set(TOKEN, webProject())
  const sources = sourcesPlugin({ providers: [rollbarSource({ apiBase: rollbar.base })], now: options.now, refreshMs: 0 })
  const { svc, agentState }: { svc: TestService; agentState: string | null } = options.agents
    ? await bootWithAgents({ dataDir: options.dataDir, plugins: [sources], sections: [sources.contextSection], tools: sources.agentTools })
    : { svc: await bootService({ dataDir: options.dataDir, plugins: [sources] }), agentState: null }
  return {
    svc,
    rollbar,
    agentState,
    async close() {
      await svc.close()
      if (!options.stub) await rollbar.close()
    },
  }
}

/** Connects a Rollbar project with `token`, which the stub must accept. */
export async function connectRollbar(svc: TestService, token = TOKEN): Promise<SourceConnection> {
  const res = await svc.post('/v1/sources/connections', { provider: 'rollbar', fields: { token } })
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  return res.body as SourceConnection
}

/** A project on a fresh repo, which maps nothing yet. */
export const rollbarProject = async (svc: TestService): Promise<Project> => addProject(svc, await initRepo())

/** Maps `project` to each connection whole, by the one scope it offers, beside whatever else it maps. */
export async function mapConnections(svc: TestService, project: Project, ...conns: SourceConnection[]): Promise<void> {
  const current = (await svc.get(`/v1/projects/${project.id}/sources`)).body as Array<{ connectionId: string; scopeId: string }>
  const added = await Promise.all(conns.map(async (conn) => {
    const [scope] = (await svc.get(`/v1/sources/connections/${conn.id}/scopes`)).body as SourceScope[]
    return { connectionId: conn.id, scopeId: scope!.id }
  }))
  const res = await svc.put(`/v1/projects/${project.id}/sources`, { sources: [...current, ...added] })
  if (res.status !== 200) throw new Error(JSON.stringify(res.body))
}

/** The path that reads an error, its `#` escaped. */
export const errorPath = (conn: SourceConnection, identifier: string, rest = '') =>
  `/v1/sources/rollbar/items/${encodeURIComponent(identifier)}${rest}?connection=${conn.id}`
