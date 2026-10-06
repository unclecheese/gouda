import type { ServerPlugin } from '@gouda/server/service.ts'
import { claudeLaunch, type AcpLaunch } from './harness.ts'
import { AgentRuntime } from './runtime.ts'
import { SessionStore } from './store.ts'

export type AgentsPluginOptions = {
  /** Replaces the Claude launch, for tests. */
  launch?: () => AcpLaunch
}

export function agentsPlugin(options: AgentsPluginOptions = {}): ServerPlugin {
  return {
    id: 'agents',
    init(ctx) {
      const store = new SessionStore(ctx.dataDir)
      const runtime = new AgentRuntime({
        store,
        events: ctx.events,
        env: ctx.env,
        cwdFor: (worktreeId) => ctx.worktrees.get(worktreeId).path,
        launch: options.launch ?? (() => claudeLaunch(ctx.env, ctx.settings.get().claudePath)),
      })
      ctx.onArchive((worktree) => runtime.stopWorktree(worktree.id))
      ctx.onDelete((worktree) => runtime.deleteWorktree(worktree.id))
      ctx.onClose(async () => {
        await runtime.shutdown()
        store.close()
      })

      const { app } = ctx
      app.get('/v1/sessions', (c) => c.json(runtime.list(c.req.query('worktreeId'))))
      app.get('/v1/sessions/running', (c) => c.json({ count: runtime.list().filter((s) => s.state === 'running' || s.state === 'needs_input').length }))
      app.post('/v1/worktrees/:id/sessions', (c) => {
        const worktree = ctx.worktrees.get(c.req.param('id'))
        if (worktree.archivedAt != null || worktree.provisioning) {
          return c.json({ error: 'worktree_unavailable', message: 'That worktree is archived or still being created.' }, 409)
        }
        return c.json(runtime.create(worktree.id), 201)
      })
      app.get('/v1/sessions/:id/events', (c) => c.json(runtime.transcript(c.req.param('id'))))
      app.post('/v1/sessions/:id/prompt', async (c) => {
        const { text } = await c.req.json()
        runtime.prompt(c.req.param('id'), typeof text === 'string' ? text : '')
        return c.body(null, 202)
      })
      app.post('/v1/sessions/:id/cancel', async (c) => {
        await runtime.cancel(c.req.param('id'))
        return c.body(null, 204)
      })
      app.post('/v1/sessions/:id/requests/:requestId', async (c) => {
        runtime.resolve(c.req.param('id'), c.req.param('requestId'), await c.req.json())
        return c.body(null, 204)
      })
      app.patch('/v1/sessions/:id', async (c) => c.json(runtime.rename(c.req.param('id'), String((await c.req.json()).title ?? ''))))
      app.post('/v1/sessions/:id/close', async (c) => c.json(await runtime.close(c.req.param('id'))))
    },
  }
}
