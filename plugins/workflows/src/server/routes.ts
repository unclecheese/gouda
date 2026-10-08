import { badRequest, conflict, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { StartWorkflowRun, WorkflowGateAnswer, WorkflowListing } from '../contract.ts'
import { resolveWorkflowInputs, WorkflowValidationError } from './definition.ts'
import { loadWorkflowFiles } from './files.ts'
import { stepUnavailable, validationCatalog, workflowCatalog, type StepKindEntry } from './kinds.ts'
import { workflowTree } from './tree.ts'
import type { WorkflowRunner } from './runs/runner.ts'

const RECENT_RUNS = 20
const MAX_RECENT_RUNS = 100

export type WorkflowRoutesOptions = {
  kinds: ReadonlyMap<string, StepKindEntry>
  runner: WorkflowRunner
  home: string
}

export function workflowRoutes(ctx: ServiceContext, { kinds, runner, home }: WorkflowRoutesOptions): void {
  const { app } = ctx
  const listing = (path: string): WorkflowListing => loadWorkflowFiles(path, home, validationCatalog(kinds))

  app.get('/v1/workflows/catalog', (c) => c.json(workflowCatalog(kinds)))

  app.get('/v1/worktrees/:id/workflows', (c) => c.json(listing(ctx.worktrees.get(c.req.param('id')).path)))

  app.post('/v1/worktrees/:id/workflow-runs', async (c) => {
    await runner.reconciled
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const body = (await c.req.json().catch(() => ({}))) as Partial<StartWorkflowRun>
    if (typeof body.workflowId !== 'string' || !body.workflowId) throw badRequest('invalid_body', 'Say which workflow to run.')
    if (worktree.archivedAt != null || worktree.provisioning) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
    const loaded = listing(worktree.path)
    const workflow = loaded.workflows.find((candidate) => candidate.id === body.workflowId)
    if (!workflow) {
      const unreadable = loaded.errors.find((candidate) => candidate.id === body.workflowId)
      if (unreadable) throw badRequest('workflow_unreadable', unreadable.message)
      throw notFound('Workflow')
    }
    // The whole tree is checked and frozen now, so a child file edited mid-run changes nothing.
    const { graph, problems } = workflowTree(workflow, loaded)
    if (problems.length) throw badRequest('workflow_unreadable', problems.join('\n'))
    const unavailable = [workflow, ...Object.values(graph)].flatMap((each) => each.steps.flatMap((step) => stepUnavailable(step, (kind) => kinds.get(kind)) ?? []))
    if (unavailable.length) throw conflict('step_kind_unavailable', unavailable.join('\n'))
    if (body.inputs != null && (typeof body.inputs !== 'object' || Array.isArray(body.inputs))) throw badRequest('invalid_body', 'Inputs must be an object.')
    let inputs
    try {
      inputs = resolveWorkflowInputs(workflow, body.inputs ?? undefined)
    } catch (error) {
      if (error instanceof WorkflowValidationError) throw badRequest('invalid_inputs', error.message)
      throw error
    }
    const runId = runner.start(worktree.id, workflow, inputs, graph)
    return c.json(runner.detail(runId), 201)
  })

  app.get('/v1/worktrees/:id/workflow-runs', (c) => c.json(runner.state.runs(ctx.worktrees.get(c.req.param('id')).id)))

  app.get('/v1/workflow-runs', (c) => {
    const limit = Number(c.req.query('limit') ?? RECENT_RUNS)
    return c.json(runner.state.recent(Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), MAX_RECENT_RUNS) : RECENT_RUNS))
  })

  // Which worktrees have runs at all, so the renderer knows where to show the Workflows tool.
  app.get('/v1/workflow-runs/worktrees', (c) => c.json(runner.state.worktreesWithRuns()))

  app.get('/v1/workflow-runs/:id', (c) => {
    const detail = runner.detail(c.req.param('id'))
    if (!detail) throw notFound('Run')
    return c.json(detail)
  })

  app.post('/v1/workflow-runs/:id/gate', async (c) => {
    await runner.reconciled
    const runId = c.req.param('id')
    const body = (await c.req.json().catch(() => ({}))) as Partial<WorkflowGateAnswer>
    if (typeof body.stepId !== 'string' || typeof body.approved !== 'boolean') throw badRequest('invalid_body', 'Say which gate, and whether it is approved.')
    const resolution = await runner.resolveGate(runId, body.stepId, body.approved)
    if (resolution === 'not-found') throw notFound('Gate')
    if (resolution === 'already-resolved') throw conflict('gate_resolved', 'This gate was already answered.')
    return c.json(runner.detail(runId))
  })
}
