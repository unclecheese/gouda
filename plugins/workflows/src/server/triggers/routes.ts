import { badRequest, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { PauseWorkflowTriggers, SetWorkflowTrigger } from '../../contract.ts'
import type { TriggerService } from './service.ts'
import type { TriggerStore } from './store.ts'

export type TriggerRoutesOptions = { triggers: TriggerService; store: TriggerStore }

/** The trigger switches. They live on the worktree's project, and are read through the worktree whose workflows they belong to. */
export function triggerRoutes(ctx: ServiceContext, { triggers, store }: TriggerRoutesOptions): void {
  const { app } = ctx

  app.get('/v1/worktrees/:id/workflow-triggers', (c) => c.json(triggers.triggers(ctx.worktrees.get(c.req.param('id')))))

  app.post('/v1/worktrees/:id/workflow-triggers', async (c) => {
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const body = (await c.req.json().catch(() => ({}))) as Partial<SetWorkflowTrigger>
    if (typeof body.workflowId !== 'string' || typeof body.triggerId !== 'string' || typeof body.enabled !== 'boolean') {
      throw badRequest('invalid_body', 'Say which trigger, and whether it is on.')
    }
    const current = triggers.triggers(worktree)
    if (!current.triggers.some((trigger) => trigger.workflowId === body.workflowId && trigger.triggerId === body.triggerId)) throw notFound('Trigger')
    store.setEnabled(worktree.projectId, body.workflowId, body.triggerId, body.enabled)
    triggers.changed(worktree.projectId)
    return c.json(triggers.triggers(worktree))
  })

  app.post('/v1/worktrees/:id/workflow-triggers/pause', async (c) => {
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const body = (await c.req.json().catch(() => ({}))) as Partial<PauseWorkflowTriggers>
    if (typeof body.paused !== 'boolean') throw badRequest('invalid_body', 'Say whether triggers are paused.')
    store.setPaused(worktree.projectId, body.paused)
    triggers.changed(worktree.projectId)
    return c.json(triggers.triggers(worktree))
  })
}
