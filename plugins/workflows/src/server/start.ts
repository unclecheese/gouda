import { badRequest, conflict, notFound } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { WorkflowListing, WorkflowValue } from '../contract.ts'
import { readsPullRequest, resolveWorkflowInputs, WorkflowValidationError } from './definition.ts'
import { unavailableSteps, type StepKindEntry } from './kinds.ts'
import type { WorkflowRunner } from './runs/runner.ts'
import { findWorkflow, workflowTree } from './tree.ts'

export type RunStarter = {
  ctx: ServiceContext
  kinds: ReadonlyMap<string, StepKindEntry>
  runner: WorkflowRunner
  listing(path: string): WorkflowListing
}

/**
 * Starts the workflow `ref` names, by id or file name, in the worktree as its checkout and the home folder have it,
 * and answers with the run's id. With `pr`, an input `for` a pull request that `inputs` leaves out takes its number.
 * A workflow whose steps read `${pr.number}` is refused in a worktree with no pull request.
 */
export async function startRun({ ctx, kinds, runner, listing }: RunStarter, worktreeId: string, ref: string, given: Record<string, WorkflowValue> = {}, pr?: number | null): Promise<string> {
  await runner.reconciled
  const worktree = ctx.worktrees.get(worktreeId)
  if (worktree.archivedAt != null || worktree.provisioning) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
  const loaded = listing(worktree.path)
  const workflow = findWorkflow(loaded.workflows, ref)
  if (!workflow) {
    const unreadable = loaded.errors.find((candidate) => candidate.id === ref || candidate.file === ref)
    if (unreadable) throw badRequest('workflow_unreadable', unreadable.message)
    throw notFound('Workflow')
  }
  // The whole tree is checked and frozen now, so a child file edited mid-run changes nothing.
  const { graph, problems } = workflowTree(workflow, loaded)
  if (problems.length) throw badRequest('workflow_unreadable', problems.join('\n'))
  const unavailable = unavailableSteps(workflow, kinds, graph)
  if (unavailable.length) throw conflict('step_kind_unavailable', unavailable.join('\n'))
  if (worktree.prNumber == null && readsPullRequest([workflow, ...Object.values(graph)].flatMap((each) => each.steps))) {
    throw conflict('no_pull_request', `${workflow.name} reads the pull request’s number, and ${worktree.name} has no pull request.`)
  }
  const forPr = pr ? workflow.inputs?.find((input) => input.for === 'pr' && !Object.hasOwn(given, input.name)) : undefined
  const filled = forPr ? { ...given, [forPr.name]: forPr.schema?.type === 'number' ? pr! : String(pr) } : given
  let inputs
  try {
    inputs = resolveWorkflowInputs(workflow, filled)
  } catch (error) {
    if (error instanceof WorkflowValidationError) throw badRequest('invalid_inputs', error.message)
    throw error
  }
  return runner.start(worktree.id, workflow, inputs, { graph })
}
