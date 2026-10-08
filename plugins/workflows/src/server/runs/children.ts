import { createHash, randomUUID } from 'node:crypto'
import {
  cancelledOutcome,
  type JsonValue,
  type LoadedWorkflow,
  type StepHandlerContext,
  type StepHandlerOutcome,
  type WorkflowBinding,
  type WorkflowChildRun,
  type WorkflowRunParent,
  type WorkflowRunStatus,
  type WorkflowStep,
  type WorkflowStepDef,
  type WorkflowValue,
} from '../../contract.ts'
import { TERMINAL_RUN } from '../../statuses.ts'
import { workflowEdges } from '../../workflow-edges.ts'
import { MISSING, readBinding } from '../bindings.ts'
import { resolveWorkflowInputs } from '../definition.ts'
import { stepOutput } from '../steps/prepare.ts'
import type { Dispatch, RunParent, RunRecord } from '../store.ts'
import { DEFAULT_MAX_CHILDREN, findWorkflow } from '../tree.ts'
import type { IsolatedWorktree } from './isolation.ts'
import type { RunState } from './state.ts'

/** How much of a child's final output its summary keeps. */
const RESULT_CHARS = 2000

const CHILD_ENDED: Partial<Record<WorkflowRunStatus, string>> = {
  failed: 'failed',
  'safety-rail': 'stopped at a limit',
  cancelled: 'was cancelled',
  'completed-with-failures': 'finished with failures',
}

/** A child run to create, with the id its dispatch chose. */
export type NewChildRun = { id: string; worktreeId: string; workflow: LoadedWorkflow; inputs: Record<string, WorkflowValue>; parent: RunParent }

type ChildServices = {
  state: RunState
  startChild(child: NewChildRun): void
  /** Records a step's outcome the way a handler's is recorded. */
  persist(run: RunRecord, step: WorkflowStep, def: WorkflowStepDef, outcome: StepHandlerOutcome): Promise<void>
  tick(runId: string): void
  /** The ready worktree an isolated child runs in, `key` naming the For-each item. Throws with the reason when it can't be made. */
  isolate(run: RunRecord, def: WorkflowStepDef, key: string | null, signal: AbortSignal): Promise<IsolatedWorktree>
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')

/** The output of the last step that finished done with nothing waiting on it, cut short. */
function runResult(run: RunRecord, steps: readonly WorkflowStep[]): string | null {
  const waitedOn = new Set([...workflowEdges(run.def.steps).values()].flat())
  const last = steps.filter((step) => step.status === 'done' && !waitedOn.has(step.stepId)).at(-1)
  return last ? stepOutput(last).slice(0, RESULT_CHARS) : null
}

/**
 * Child runs: a step reserves a dispatch, starts the child from the root's frozen tree, and waits
 * without a slot. A child's finish settles its dispatch and the step that waits on it. Each dispatch
 * state is written before the next effect, so asking again, after a restart or a retry, finds the
 * child already started instead of starting another.
 */
export class ChildRuns {
  readonly #services: ChildServices

  constructor(services: ChildServices) {
    this.#services = services
  }

  /** `workflow`: starts the step's child run, or finds the one it already started, and waits on it. */
  async runSingle(ctx: StepHandlerContext): Promise<StepHandlerOutcome> {
    const { state } = this.#services
    const run = state.run(ctx.run.id)
    if (!run) return { status: 'failed', error: 'The run is gone.' }
    const root = run.rootRunId === run.id ? run : state.run(run.rootRunId)
    const child = findWorkflow(Object.values(root?.graph ?? {}), ctx.def.workflow ?? '')
    if (!child) return { status: 'failed', error: `Workflow '${ctx.def.workflow}' isn't in the tree this run started with.` }
    let inputs
    try {
      inputs = resolveWorkflowInputs(child, this.#bound(ctx))
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : 'The child’s inputs could not be read.' }
    }
    const limit = root?.def.maxChildren ?? DEFAULT_MAX_CHILDREN
    try {
      if (!(await this.#dispatch(run, ctx, null, child, inputs, limit))) {
        return { status: 'safety-rail', error: `Child run limit reached: ${limit} of ${limit} child runs started.` }
      }
    } catch (error) {
      if (ctx.signal.aborted) return cancelledOutcome
      return { status: 'failed', error: error instanceof Error ? error.message : 'The child run could not start.' }
    }
    return { status: 'waiting-children' }
  }

  /** The values a step's `with` bindings read. A missing one is left out, for the child's default to fill. */
  #bound(ctx: StepHandlerContext): Record<string, JsonValue> {
    const bound: Record<string, JsonValue> = {}
    for (const [name, binding] of Object.entries(ctx.def.with ?? {})) {
      const value = readBinding(binding as WorkflowBinding, { inputs: ctx.inputs, steps: ctx.values })
      if (value !== MISSING) bound[name] = value
    }
    return bound
  }

  /**
   * Reserves the child's dispatch and carries it as far as a started run. `itemKey` is null for a single
   * child. Null when the dispatch is new and the root's tree has already started `limit` children. An
   * isolated child waits for its worktree first, the one made for this dispatch already if there is one.
   */
  async #dispatch(
    run: RunRecord, ctx: StepHandlerContext, itemKey: string | null, workflow: LoadedWorkflow, inputs: Record<string, WorkflowValue>, limit: number,
  ): Promise<Dispatch | null> {
    const { state } = this.#services
    const { stepId } = ctx.step
    const callerKey = `${run.id}:${stepId}:${itemKey == null ? 'single' : `item:${hash(itemKey).slice(0, 16)}`}`
    const dispatch = state.reserveDispatch({
      callerKey,
      rootRunId: run.rootRunId,
      parentRunId: run.id,
      parentStepId: stepId,
      itemKey,
      fingerprint: hash(JSON.stringify({ workflowId: workflow.id, inputs })),
      childRunId: randomUUID(),
    }, limit)
    if (!dispatch) return null
    if (dispatch.state === 'reserved') {
      dispatch.worktreeId = ctx.def.isolation === 'worktree'
        ? (await this.#services.isolate(run, ctx.def, itemKey, ctx.signal)).worktreeId
        : run.worktreeId
      dispatch.state = 'worktree-ready'
      state.updateDispatch(callerKey, { state: dispatch.state, worktreeId: dispatch.worktreeId })
    }
    if (dispatch.state === 'worktree-ready') {
      if (!state.run(dispatch.childRunId)) {
        const parent = { runId: run.id, stepId, rootRunId: run.rootRunId, invocationKey: callerKey }
        this.#services.startChild({ id: dispatch.childRunId, worktreeId: dispatch.worktreeId!, workflow, inputs, parent })
      }
      dispatch.state = 'run-started'
      state.updateDispatch(callerKey, { state: dispatch.state })
    }
    return dispatch
  }

  /** A run ended. When something started it, its dispatch is done and the step waiting on it may settle. */
  async finished(run: RunRecord): Promise<void> {
    if (!run.parentRunId || !run.parentStepId) return
    const dispatch = this.#services.state.dispatchOf(run.id)
    if (dispatch && dispatch.state !== 'terminal') this.#services.state.updateDispatch(dispatch.callerKey, { state: 'terminal' })
    await this.settle(run.parentRunId, run.parentStepId)
  }

  /**
   * Settles a step waiting on its child runs once they have all finished: done when they all are,
   * failed otherwise. Does nothing while one is still going, or once the step has settled.
   */
  async settle(runId: string, stepId: string): Promise<void> {
    const { state } = this.#services
    const run = state.run(runId)
    const step = state.step(runId, stepId)
    const def = run?.def.steps.find((candidate) => candidate.id === stepId)
    if (!run || !step || !def || step.status !== 'waiting-children') return
    const children = state.dispatches(runId, stepId).map((dispatch) => state.run(dispatch.childRunId))
    if (!children.length || children.some((child) => !child || !TERMINAL_RUN.has(child.status))) return
    await this.#services.persist(run, step, def, this.#outcome(children[0]!))
    this.#services.tick(runId)
  }

  #outcome(child: RunRecord): StepHandlerOutcome {
    const summary = {
      runId: child.id,
      worktreeId: child.worktreeId,
      status: child.status,
      result: runResult(child, this.#services.state.steps(child.id)),
      outputs: child.outputs ?? {},
      usage: child.usage,
      ...(child.error ? { error: child.error } : {}),
    }
    const structured = { child: summary, outputs: child.outputs ?? {} }
    if (child.status === 'done') return { status: 'done', structured }
    const ended = CHILD_ENDED[child.status] ?? child.status
    return { status: 'failed', error: `Child run '${child.name}' ${ended}${child.error ? `: ${child.error}` : '.'}`, structured }
  }

  /** The run and step that started a child run. */
  parent(run: RunRecord): WorkflowRunParent | null {
    if (!run.parentRunId || !run.parentStepId) return null
    const parent = this.#services.state.run(run.parentRunId)
    if (!parent) return null
    const stepName = parent.def.steps.find((step) => step.id === run.parentStepId)?.name ?? run.parentStepId
    return { runId: parent.id, worktreeId: parent.worktreeId, name: parent.name, stepId: run.parentStepId, stepName }
  }

  /** The runs a run's steps started, in the order they were asked for. */
  children(runId: string): WorkflowChildRun[] {
    const { state } = this.#services
    return state.dispatches(runId).flatMap((dispatch) => {
      const child = state.run(dispatch.childRunId)
      if (!child) return []
      return [{
        stepId: dispatch.parentStepId,
        key: dispatch.itemKey,
        runId: child.id,
        worktreeId: child.worktreeId,
        name: child.name,
        status: child.status,
        error: child.error,
        result: runResult(child, state.steps(child.id)),
        outputs: child.outputs,
        usage: child.usage,
      }]
    })
  }
}
