import { badRequest, conflict, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { ArchiveRunWorktrees } from '../contract.ts'
import { LIVE_RUN } from '../statuses.ts'
import type { WorkflowRunner } from './runs/runner.ts'

const bodyOf = async (req: { json(): Promise<unknown> }): Promise<{ stepId: string; prompt?: unknown }> => {
  const body = (await req.json().catch(() => ({}))) as { stepId?: unknown; prompt?: unknown }
  if (typeof body.stepId !== 'string' || !body.stepId) throw badRequest('invalid_body', 'Say which step.')
  return { ...body, stepId: body.stepId }
}

/** Cancel, kill, retry, and archiving a finished run's worktrees. Each waits for the restart sweep, so it can't race it. */
export function runActionRoutes(ctx: ServiceContext, runner: WorkflowRunner): void {
  const { app } = ctx
  const existingRun = (runId: string) => {
    const run = runner.state.run(runId)
    if (!run) throw notFound('Run')
    return run
  }

  app.post('/v1/workflow-runs/:id/cancel', async (c) => {
    await runner.reconciled
    await runner.cancelRun(existingRun(c.req.param('id')).id)
    return c.json({ ok: true })
  })

  app.post('/v1/workflow-runs/:id/kill', async (c) => {
    await runner.reconciled
    const run = existingRun(c.req.param('id'))
    const { stepId } = await bodyOf(c.req)
    if (!runner.state.step(run.id, stepId)) throw notFound('Step')
    await runner.killStep(run.id, stepId)
    return c.json({ ok: true })
  })

  app.post('/v1/workflow-runs/:id/retry', async (c) => {
    await runner.reconciled
    const run = existingRun(c.req.param('id'))
    const { stepId, prompt } = await bodyOf(c.req)
    if (prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim())) throw badRequest('invalid_body', 'Write the prompt to retry with.')
    const result = runner.retryStep(run.id, stepId, prompt)
    if (result.outcome === 'not-found') throw notFound('Step')
    if (result.outcome === 'refused') throw conflict('not_retryable', result.error)
    return c.json({ ok: true })
  })

  app.post('/v1/workflow-runs/:id/archive-worktrees', async (c) => {
    await runner.reconciled
    const run = existingRun(c.req.param('id'))
    if (LIVE_RUN.has(run.status)) throw conflict('run_live', 'Wait for the run to finish before archiving its worktrees.')
    const body = (await c.req.json().catch(() => ({}))) as ArchiveRunWorktrees
    await runner.archiveWorktrees(run.id, body?.force === true)
    return c.json(runner.detail(run.id))
  })
}
