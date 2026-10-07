import type { WorkflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import { Terminals } from './terminals.ts'
import { commandStep, type CommandStepServices } from './workflow-steps.ts'

export type TerminalPluginOptions = {
  /** Overrides the login shell, for tests. */
  shell?: string
  /** Where `terminal:command` is offered as a workflow step. */
  workflows?: Pick<WorkflowsPlugin, 'register'>
}

export type TerminalPlugin = ServerPlugin & {
  /** The service's terminals, for other plugins to open their own in; null until init. */
  terminals(): Terminals | null
}

export function terminalPlugin(options: TerminalPluginOptions = {}): TerminalPlugin {
  let shared: Terminals | null = null
  let stepServices: CommandStepServices | null = null
  options.workflows?.register('terminal:command', commandStep(() => stepServices))
  return {
    id: 'terminal',
    terminals: () => shared,
    init(ctx) {
      stepServices = { worktrees: ctx.worktrees, env: ctx.env }
      const terminals = new Terminals({ events: ctx.events, env: ctx.env, shell: options.shell })
      shared = terminals
      ctx.onArchive((worktree) => terminals.closeWorktree(worktree.id))
      ctx.onDelete((worktree) => terminals.closeWorktree(worktree.id))
      ctx.onClose(() => terminals.shutdown())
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
    },
  }
}
