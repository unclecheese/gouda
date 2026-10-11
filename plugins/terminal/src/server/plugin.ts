import type { AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import type { WorkflowRunChanged } from '@gouda/plugin-workflows/contract.ts'
import type { WorkflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { DevServerConfigured, DevServerLogs, DevServerSettings, DevServerStatus } from '../contract.ts'
import { devServerTools } from './agent-tools.ts'
import { DevServerStore, patchDevServerSettings } from './dev-server-store.ts'
import { DevServers } from './dev-servers.ts'
import { Terminals } from './terminals.ts'
import { commandStep, devServerStep, type CommandStepServices, type DevServerStepServices } from './workflow-steps.ts'

export type TerminalPluginOptions = {
  /** Overrides the login shell, for tests. */
  shell?: string
  /** Where `terminal:command` and `terminal:dev-server` are offered as workflow steps. */
  workflows?: Pick<WorkflowsPlugin, 'register'>
  /** How long a stopping dev server gets after SIGTERM before SIGKILL, for tests. */
  stopGraceMs?: number
  /** Replaces the check that nothing listens on a port, for tests. */
  isFree?: (port: number) => Promise<boolean>
}

export type TerminalPlugin = ServerPlugin & {
  /** The service's terminals, for other plugins to open their own in; null until init. */
  terminals(): Terminals | null
  /** Each worktree's dev server; null until init. */
  devServers(): DevServers | null
  /** Offers this plugin's step kinds on `workflows`, for a service that makes the workflows plugin after this one. */
  offerSteps(workflows: Pick<WorkflowsPlugin, 'register'>): void
  /** Claude's `dev_server` tool. */
  agentTools: AgentTool[]
}

const USER = { by: { kind: 'user' } } as const

export function terminalPlugin(options: TerminalPluginOptions = {}): TerminalPlugin {
  let shared: Terminals | null = null
  let servers: DevServers | null = null
  let stepServices: CommandStepServices | null = null
  let devServerServices: DevServerStepServices | null = null
  const offerSteps = (workflows: Pick<WorkflowsPlugin, 'register'>) => {
    workflows.register('terminal:command', commandStep(() => stepServices))
    workflows.register('terminal:dev-server', devServerStep(() => devServerServices))
  }
  if (options.workflows) offerSteps(options.workflows)
  return {
    id: 'terminal',
    terminals: () => shared,
    devServers: () => servers,
    offerSteps,
    agentTools: devServerTools(() => servers),
    init(ctx) {
      stepServices = { worktrees: ctx.worktrees, env: ctx.env }
      const store = new DevServerStore(ctx.dataDir)
      const terminals = new Terminals({ events: ctx.events, env: ctx.env, shell: options.shell })
      const devServers = new DevServers({ terminals, store, worktrees: ctx.worktrees, events: ctx.events, graceMs: options.stopGraceMs, isFree: options.isFree })
      shared = terminals
      servers = devServers
      devServerServices = { devServers, events: ctx.events }
      const stopHearingRuns = ctx.events.subscribe((channel, payload) => {
        if (channel === 'workflows:run-changed') devServers.runChanged(payload as WorkflowRunChanged)
      })
      ctx.onArchive(async (worktree) => {
        await devServers.stop(worktree.id)
        terminals.closeWorktree(worktree.id)
      })
      ctx.onDelete(async (worktree) => {
        await devServers.stop(worktree.id)
        terminals.closeWorktree(worktree.id)
        store.forgetWorktree(worktree.id)
      })
      // Closers run last first: the dev servers stop, then the terminals, then the store closes.
      ctx.onClose(() => store.close())
      ctx.onClose(() => terminals.shutdown())
      ctx.onClose(() => devServers.close())
      ctx.onClose(stopHearingRuns)

      let configured = JSON.stringify(store.configured())
      const publishConfigured = () => {
        const next = store.configured()
        if (JSON.stringify(next) === configured) return
        configured = JSON.stringify(next)
        ctx.events.publish('dev-server:configured', next satisfies DevServerConfigured)
      }
      ctx.onRemoveProject((project) => {
        store.forgetProject(project.id)
        publishConfigured()
      })

      ctx.onSocket(/^\/v1\/terminals\/([^/]+)\/stream$/, (ws, match) => terminals.attach(match[1]!, ws))

      const { app } = ctx
      app.get('/v1/terminals', (c) => c.json(terminals.list(c.req.query('worktreeId'))))
      app.post('/v1/worktrees/:id/terminals', async (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        if (worktree.archivedAt != null || worktree.provisioning) {
          return c.json({ error: 'worktree_unavailable', message: 'That worktree is archived or still being created.' }, 409)
        }
        const body = (await c.req.json().catch(() => ({}))) as { cols?: number; rows?: number; command?: unknown; title?: unknown }
        const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : undefined)
        return c.json(terminals.create(worktree.id, worktree.path, { cols: body.cols, rows: body.rows, command: text(body.command, 4096), title: text(body.title, 120) }), 201)
      })
      app.delete('/v1/terminals/:id', (c) => (terminals.close(c.req.param('id')) ? c.body(null, 204) : c.json({ error: 'not_found', message: 'Terminal not found.' }, 404)))

      app.get('/v1/dev-server/configured', (c) => c.json(store.configured() satisfies DevServerConfigured))
      app.get('/v1/projects/:id/dev-server/settings', (c) => c.json(store.settings(ctx.projects.get(c.req.param('id')).id) satisfies DevServerSettings))
      app.patch('/v1/projects/:id/dev-server/settings', async (c) => {
        const { id } = ctx.projects.get(c.req.param('id'))
        const next = patchDevServerSettings(store.settings(id), await c.req.json())
        store.writeSettings(id, next)
        publishConfigured()
        return c.json(next satisfies DevServerSettings)
      })
      const worktreeOf = (id: string) => ctx.worktrees.get(id).id
      app.get('/v1/worktrees/:id/dev-server', (c) => c.json(devServers.status(worktreeOf(c.req.param('id'))) satisfies DevServerStatus))
      app.post('/v1/worktrees/:id/dev-server/start', async (c) => c.json((await devServers.ensure(worktreeOf(c.req.param('id')), USER)) satisfies DevServerStatus))
      app.post('/v1/worktrees/:id/dev-server/restart', async (c) => c.json((await devServers.restart(worktreeOf(c.req.param('id')), USER)) satisfies DevServerStatus))
      app.post('/v1/worktrees/:id/dev-server/stop', async (c) => c.json((await devServers.stop(worktreeOf(c.req.param('id')))) satisfies DevServerStatus))
      app.post('/v1/worktrees/:id/dev-server/adopt', (c) => {
        const id = worktreeOf(c.req.param('id'))
        devServers.adopt(id)
        return c.json(devServers.status(id) satisfies DevServerStatus)
      })
      app.get('/v1/worktrees/:id/dev-server/logs', (c) => {
        const lines = Math.floor(Number(c.req.query('lines') ?? 100))
        const text = devServers.logs(worktreeOf(c.req.param('id')), Number.isFinite(lines) && lines > 0 ? Math.min(lines, 5000) : 100)
        return c.json({ text } satisfies DevServerLogs)
      })
    },
  }
}
