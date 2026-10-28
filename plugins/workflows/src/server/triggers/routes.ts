import type { Worktree } from '@gouda/protocol/domain.ts'
import { badRequest, conflict, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { PauseAllWorkflowTriggers, PauseWorkflowTriggers, RunScheduleNow, RunScheduleNowResult, SetWorkflowTrigger, WorkflowsSummary } from '../../contract.ts'
import type { WorkflowRunner } from '../runs/runner.ts'
import type { Scheduler } from './scheduler.ts'
import type { TriggerService } from './service.ts'
import type { TriggerStore } from './store.ts'

export type TriggerRoutesOptions = { triggers: TriggerService; store: TriggerStore; scheduler: Scheduler; runner: WorkflowRunner }

/**
 * The trigger switches, and each schedule's history and Run now. They live on the worktree's project,
 * and are read through the worktree whose workflows they belong to.
 */
export function triggerRoutes(ctx: ServiceContext, { triggers, store, scheduler, runner }: TriggerRoutesOptions): void {
  const { app } = ctx

  const summary = async (): Promise<WorkflowsSummary> => {
    const projects = ctx.projects.list()
    const paused = projects.filter((project) => store.paused(project.id)).length
    const upcoming = await scheduler.upcoming()
    return {
      runs: runner.state.liveRootRuns().map(({ id, name, worktreeId }) => ({ id, name, worktreeId })),
      next: upcoming[0] ? { workflow: upcoming[0].workflow, at: upcoming[0].at } : null,
      upcoming,
      paused: paused === 0 ? 'none' : paused === projects.length ? 'all' : 'some',
    }
  }

  /** Refuses a schedule only the worktree's branch has, since schedules run what the default branch has committed. */
  const onDefaultBranch = async (worktree: Worktree, workflowId: string, triggerId: string) => {
    const listed = (await triggers.triggers(worktree)).triggers.find((trigger) => trigger.workflowId === workflowId && trigger.triggerId === triggerId)
    if (listed?.schedule && !listed.schedule.onDefaultBranch) {
      throw conflict('not_on_default_branch', `This schedule isn't on ${listed.schedule.defaultBranch} yet, so it won't run.`)
    }
  }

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

  app.get('/v1/workflows/summary', async (c) => c.json(await summary()))

  app.post('/v1/workflow-triggers/pause', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<PauseAllWorkflowTriggers>
    if (typeof body.paused !== 'boolean') throw badRequest('invalid_body', 'Say whether triggers are paused.')
    for (const project of ctx.projects.list()) {
      store.setPaused(project.id, body.paused)
      triggers.changed(project.id)
    }
    return c.json(await summary())
  })

  app.get('/v1/worktrees/:id/workflow-triggers/history', async (c) => {
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const workflowId = c.req.query('workflowId')
    const triggerId = c.req.query('triggerId')
    if (!workflowId || !triggerId) throw badRequest('invalid_query', 'Say which schedule.')
    await onDefaultBranch(worktree, workflowId, triggerId)
    return c.json(await scheduler.history({ projectId: worktree.projectId, workflowId, triggerId }))
  })

  app.post('/v1/worktrees/:id/workflow-triggers/run-now', async (c) => {
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const body = (await c.req.json().catch(() => ({}))) as Partial<RunScheduleNow>
    if (typeof body.workflowId !== 'string' || typeof body.triggerId !== 'string') throw badRequest('invalid_body', 'Say which schedule.')
    await onDefaultBranch(worktree, body.workflowId, body.triggerId)
    const subject = await scheduler.runNow({ projectId: worktree.projectId, workflowId: body.workflowId, triggerId: body.triggerId }, { ignoreLive: body.ignoreLive === true })
    return c.json({ subject } satisfies RunScheduleNowResult, 202)
  })
}
