import { badRequest, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { PauseWorkflowTriggers, RunScheduleNow, RunScheduleNowResult, SetWorkflowTrigger } from '../../contract.ts'
import type { Scheduler } from './scheduler.ts'
import type { TriggerService } from './service.ts'
import type { TriggerStore } from './store.ts'

export type TriggerRoutesOptions = { triggers: TriggerService; store: TriggerStore; scheduler: Scheduler }

/**
 * The trigger switches, and each schedule's history and Run now. They live on the worktree's project,
 * and are read through the worktree whose workflows they belong to.
 */
export function triggerRoutes(ctx: ServiceContext, { triggers, store, scheduler }: TriggerRoutesOptions): void {
  const { app } = ctx

  app.get('/v1/worktrees/:id/workflow-triggers', async (c) => c.json(await triggers.triggers(ctx.worktrees.get(c.req.param('id')))))

  app.post('/v1/worktrees/:id/workflow-triggers', async (c) => {
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const body = (await c.req.json().catch(() => ({}))) as Partial<SetWorkflowTrigger>
    if (typeof body.workflowId !== 'string' || typeof body.triggerId !== 'string' || typeof body.enabled !== 'boolean') {
      throw badRequest('invalid_body', 'Say which trigger, and whether it is on.')
    }
    const current = await triggers.triggers(worktree)
    if (!current.triggers.some((trigger) => trigger.workflowId === body.workflowId && trigger.triggerId === body.triggerId)) throw notFound('Trigger')
    store.setEnabled(worktree.projectId, body.workflowId, body.triggerId, body.enabled)
    triggers.changed(worktree.projectId)
    return c.json(await triggers.triggers(worktree))
  })

  app.post('/v1/worktrees/:id/workflow-triggers/pause', async (c) => {
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const body = (await c.req.json().catch(() => ({}))) as Partial<PauseWorkflowTriggers>
    if (typeof body.paused !== 'boolean') throw badRequest('invalid_body', 'Say whether triggers are paused.')
    store.setPaused(worktree.projectId, body.paused)
    triggers.changed(worktree.projectId)
    return c.json(await triggers.triggers(worktree))
  })

  app.get('/v1/worktrees/:id/workflow-triggers/history', async (c) => {
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const workflowId = c.req.query('workflowId')
    const triggerId = c.req.query('triggerId')
    if (!workflowId || !triggerId) throw badRequest('invalid_query', 'Say which schedule.')
    return c.json(await scheduler.history({ projectId: worktree.projectId, workflowId, triggerId }))
  })

  app.post('/v1/worktrees/:id/workflow-triggers/run-now', async (c) => {
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const body = (await c.req.json().catch(() => ({}))) as Partial<RunScheduleNow>
    if (typeof body.workflowId !== 'string' || typeof body.triggerId !== 'string') throw badRequest('invalid_body', 'Say which schedule.')
    const subject = await scheduler.runNow({ projectId: worktree.projectId, workflowId: body.workflowId, triggerId: body.triggerId }, { ignoreLive: body.ignoreLive === true })
    return c.json({ subject } satisfies RunScheduleNowResult, 202)
  })
}
