import type { ClaudeGenerator } from '@gouda/server/claude.ts'
import { badRequest, conflict, HttpError, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { refId, type CreateWorkflowSource, type SaveWorkflowDraft, type SaveWorkflowSource, type StartWorkflowRun, type WorkflowGateAnswer, type WorkflowLayer, type WorkflowListing } from '../contract.ts'
import { requestPrompt, systemPrompt, writeInput, writeWithClaude } from './claude.ts'
import { resolveWorkflowInputs, WorkflowValidationError } from './definition.ts'
import { draftBody, type DraftStore } from './drafts.ts'
import { loadWorkflowFiles, readWorkflowFiles } from './files.ts'
import { unavailableSteps, validationCatalog, workflowCatalog, type StepKindEntry } from './kinds.ts'
import { otherLayer, WorkflowSources, workflowRef } from './sources.ts'
import { workflowTree } from './tree.ts'
import type { WorkflowRunner } from './runs/runner.ts'

const RECENT_RUNS = 20
const MAX_RECENT_RUNS = 100

export type WorkflowRoutesOptions = {
  kinds: ReadonlyMap<string, StepKindEntry>
  runner: WorkflowRunner
  drafts: DraftStore
  home: string
  /** Asks Claude to write a workflow. */
  claude: ClaudeGenerator
}

export function workflowRoutes(ctx: ServiceContext, { kinds, runner, drafts, home, claude }: WorkflowRoutesOptions): void {
  const { app } = ctx
  const listing = (path: string): WorkflowListing => loadWorkflowFiles(path, home, validationCatalog(kinds))

  app.get('/v1/workflows/catalog', (c) => c.json(workflowCatalog(kinds)))

  const sources = new WorkflowSources(home, validationCatalog(kinds))
  const files = '/v1/worktrees/:id/workflow-files'
  const refOf = (c: { req: { param(name: string): string | undefined } }) => workflowRef(c.req.param('layer'), c.req.param('file'))
  const writable = (id: string, layer: WorkflowLayer): Worktree => {
    const worktree = ctx.worktrees.get(id)
    if (layer === 'repo' && (worktree.archivedAt != null || worktree.provisioning)) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
    return worktree
  }
  // A file written to the checkout shows in Changes straight away, even when the counts read the same.
  const wrote = (worktree: Worktree, layer: WorkflowLayer) => {
    if (layer === 'repo') void ctx.gitStatus.refresh(worktree, { force: true })
  }

  app.post(files, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<CreateWorkflowSource>
    if (typeof body.name !== 'string') throw badRequest('invalid_body', 'Give the new workflow a name.')
    if (body.text !== undefined && typeof body.text !== 'string') throw badRequest('invalid_body', 'Send the new workflow’s text as TOML.')
    const { layer } = workflowRef(body.layer, 'new')
    const worktree = writable(c.req.param('id'), layer)
    if (body.preview === true) return c.json(sources.create(worktree, layer, body.name, { preview: true }))
    const source = sources.create(worktree, layer, body.name, { text: body.text })
    wrote(worktree, layer)
    return c.json(source, 201)
  })

  app.get(`${files}/:layer/:file`, (c) => {
    const ref = refOf(c)
    return c.json(sources.read(ctx.worktrees.get(c.req.param('id')), ref))
  })

  app.post(`${files}/:layer/:file/validate`, async (c) => {
    const ref = refOf(c)
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown; definition?: unknown }
    return c.json(sources.check(ctx.worktrees.get(c.req.param('id')), ref, body))
  })

  app.put(`${files}/:layer/:file`, async (c) => {
    const ref = refOf(c)
    const body = (await c.req.json().catch(() => ({}))) as Partial<SaveWorkflowSource>
    const worktree = writable(c.req.param('id'), ref.layer)
    const source = sources.save(worktree, ref, body)
    drafts.remove(worktree.id, ref)
    wrote(worktree, ref.layer)
    return c.json(source)
  })

  app.delete(`${files}/:layer/:file`, (c) => {
    const ref = refOf(c)
    const worktree = writable(c.req.param('id'), ref.layer)
    sources.remove(worktree, ref)
    drafts.remove(worktree.id, ref)
    wrote(worktree, ref.layer)
    return c.body(null, 204)
  })

  // Claude writes a new workflow, or revises the TOML it's sent. Nothing is written: the editor shows the answer to apply or discard.
  app.post(`${files}/:layer/:file/claude`, async (c) => {
    const ref = refOf(c)
    const worktree = ctx.worktrees.get(c.req.param('id'))
    const { instruction, toml, name } = writeInput(await c.req.json().catch(() => ({})))
    // A repo file that shadows the personal file being edited is that workflow, not another.
    const others = readWorkflowFiles(worktree.path, home, validationCatalog(kinds)).workflows.filter((workflow) => workflow.file !== ref.file)
    try {
      return c.json(await writeWithClaude({
        generate: claude,
        check: (text) => sources.check(worktree, ref, { text }),
        system: systemPrompt(workflowCatalog(kinds).kinds, others),
        prompt: requestPrompt(instruction, toml, name),
        cwd: worktree.path,
        signal: c.req.raw.signal,
      }))
    } catch (error) {
      throw new HttpError(502, 'claude_failed', messageOf(error, "Claude couldn't answer."))
    }
  })

  app.get(`${files}/:layer/:file/draft`, (c) => {
    const ref = refOf(c)
    return c.json(drafts.get(ctx.worktrees.get(c.req.param('id')).id, ref))
  })

  app.put(`${files}/:layer/:file/draft`, async (c) => {
    const ref = refOf(c)
    const body = (await c.req.json().catch(() => ({}))) as Partial<SaveWorkflowDraft>
    return c.json(drafts.put(ctx.worktrees.get(c.req.param('id')).id, ref, draftBody(body)))
  })

  app.delete(`${files}/:layer/:file/draft`, (c) => {
    const ref = refOf(c)
    drafts.remove(ctx.worktrees.get(c.req.param('id')).id, ref)
    return c.body(null, 204)
  })

  app.post(`${files}/:layer/:file/duplicate`, (c) => {
    const ref = refOf(c)
    const worktree = writable(c.req.param('id'), otherLayer(ref.layer))
    const source = sources.duplicate(worktree, ref)
    wrote(worktree, source.layer)
    return c.json(source, 201)
  })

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
    const unavailable = unavailableSteps(workflow, kinds, graph)
    if (unavailable.length) throw conflict('step_kind_unavailable', unavailable.join('\n'))
    if (body.inputs != null && (typeof body.inputs !== 'object' || Array.isArray(body.inputs))) throw badRequest('invalid_body', 'Inputs must be an object.')
    let inputs
    try {
      inputs = resolveWorkflowInputs(workflow, body.inputs ?? undefined)
    } catch (error) {
      if (error instanceof WorkflowValidationError) throw badRequest('invalid_inputs', error.message)
      throw error
    }
    const runId = runner.start(worktree.id, workflow, inputs, { graph })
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
