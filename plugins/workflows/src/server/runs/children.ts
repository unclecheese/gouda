import { createHash, randomUUID } from 'node:crypto'
import { messageOf } from '@gouda/ui/errors.ts'
import {
  cancelledOutcome,
  type ForEachChild,
  type ForEachOutput,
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
import { FINISHED_STEP, TERMINAL_RUN } from '../../statuses.ts'
import { workflowEdges } from '../../workflow-edges.ts'
import { MISSING, readBinding } from '../bindings.ts'
import { resolveWorkflowInputs } from '../definition.ts'
import type { Dispatch } from '../dispatch-ledger.ts'
import { buildRoster } from '../roster.ts'
import { stepOutput } from '../steps/prepare.ts'
import type { RunParent, RunRecord } from '../store.ts'
import { DEFAULT_MAX_CHILDREN, findWorkflow } from '../tree.ts'
import { ownerOf, type IsolatedWorktree, type IsolationOwner } from './isolation.ts'
import { retryRecord } from './retry.ts'
import type { RunState } from './state.ts'

/** How much of a child's final output its summary keeps. */
const RESULT_CHARS = 2000

const CHILD_ENDED: Partial<Record<WorkflowRunStatus, string>> = {
  failed: 'failed',
  'safety-rail': 'stopped at a limit',
  cancelled: 'was cancelled',
  'completed-with-failures': 'finished with failures',
}

/** A child run to create, with the id its dispatch chose, and a For-each item's title for its name. */
export type NewChildRun = { id: string; worktreeId: string; workflow: LoadedWorkflow; inputs: Record<string, WorkflowValue>; parent: RunParent; name?: string }

/** One child a step asks for: a For-each item's key and title, or neither for a `workflow` step's one child. */
type ChildItem = { key: string | null; title?: string; inputs: Record<string, WorkflowValue> }

/** The run a step belongs to, the workflow its children run, from the root's frozen tree, and how many child runs the tree may start. */
type ChildTree = { run: RunRecord; workflow: LoadedWorkflow; limit: number }

type ChildServices = {
  state: RunState
  startChild(child: NewChildRun): void
  /** Records a step's outcome the way a handler's is recorded. */
  persist(run: RunRecord, step: WorkflowStep, def: WorkflowStepDef, outcome: StepHandlerOutcome): Promise<void>
  tick(runId: string): void
  /** The ready worktree an isolated child runs in, branched from `worktreeId`. Throws with the reason when it can't be made. */
  isolate(worktreeId: string, owner: IsolationOwner, signal: AbortSignal): Promise<IsolatedWorktree>
  /** The ready worktree `target` a step names for its child, in `worktreeId`'s project. Throws with the reason when it isn't one. */
  named(worktreeId: string, target: string, signal: AbortSignal): Promise<IsolatedWorktree>
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A child run as its parent step's output names it, with `result` after its status when given, since templates render it in this order. */
const childSummary = (child: RunRecord, result?: { result: string | null }) => ({
  runId: child.id,
  worktreeId: child.worktreeId,
  status: child.status,
  ...result,
  outputs: child.outputs ?? {},
  usage: child.usage,
  ...(child.error ? { error: child.error } : {}),
})

/** The output of the last step that finished with nothing waiting on it, cut short. */
function runResult(run: RunRecord, steps: readonly WorkflowStep[]): string | null {
  const waitedOn = new Set([...workflowEdges(run.def.steps).values()].flat())
  const last = steps.filter((step) => FINISHED_STEP.has(step.status) && !waitedOn.has(step.stepId)).at(-1)
  return last ? stepOutput(last, run.def.steps.find((def) => def.id === last.stepId)).slice(0, RESULT_CHARS) : null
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

  /**
   * `workflow`: starts the step's child run, or finds the one it already started, and waits on it. The child
   * runs in the worktree the step's `worktree` reads, when it has one.
   */
  async runSingle(ctx: StepHandlerContext): Promise<StepHandlerOutcome> {
    const tree = this.#tree(ctx)
    if ('status' in tree) return tree
    let inputs
    try {
      inputs = resolveWorkflowInputs(tree.workflow, this.#bound(ctx))
    } catch (error) {
      return { status: 'failed', error: messageOf(error, 'The child’s inputs could not be read.') }
    }
    let target: string | undefined
    if (ctx.def.worktree) {
      const named = readBinding(ctx.def.worktree, { inputs: ctx.inputs, steps: ctx.values })
      if (typeof named !== 'string' || !named) return { status: 'failed', error: 'The worktree to run the child in isn’t a worktree’s id.' }
      target = named
    }
    return this.#dispatch(tree, ctx, [{ key: null, inputs }], ctx.def.isolation === 'worktree', target)
  }

  /**
   * `for-each`: builds the roster from the step's list, freezes it on the step, and starts a child run
   * per item, or finds the ones it already started, then waits on them all. A list that can't be run
   * whole starts none, and an empty one is done. Each child works in a worktree of its own unless the
   * step says shared.
   */
  async runEach(ctx: StepHandlerContext): Promise<StepHandlerOutcome> {
    const tree = this.#tree(ctx)
    if ('status' in tree) return tree
    const { state } = this.#services
    const record = state.step(tree.run.id, ctx.step.stepId)?.inputs
    let roster = retryRecord(record).roster
    if (!roster) {
      try {
        roster = buildRoster(ctx.def, tree.workflow, { inputs: ctx.inputs, steps: ctx.values })
      } catch (error) {
        return { status: 'failed', error: messageOf(error, 'The list could not be read.') }
      }
      state.setStep(ctx.step.id, { inputs: { ...(record as object | null), roster } })
    }
    if (!roster.length) return { status: 'done', structured: { children: [], total: 0, done: 0, failed: 0 } satisfies ForEachOutput }
    return this.#dispatch(tree, ctx, roster, (ctx.def.isolation ?? 'worktree') === 'worktree')
  }

  #tree(ctx: StepHandlerContext): ChildTree | StepHandlerOutcome {
    const { state } = this.#services
    const run = state.run(ctx.run.id)
    if (!run) return { status: 'failed', error: 'The run is gone.' }
    const root = run.rootRunId === run.id ? run : state.run(run.rootRunId)
    const workflow = findWorkflow(Object.values(root?.graph ?? {}), ctx.def.workflow ?? '')
    if (!workflow) return { status: 'failed', error: `Workflow '${ctx.def.workflow}' isn't in the tree this run started with.` }
    return { run, workflow, limit: root?.def.maxChildren ?? DEFAULT_MAX_CHILDREN }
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
   * Reserves a dispatch for each child, all or none, and carries each as far as a started run, then
   * waits. Reserving stops at a limit when the new ones would take the root's tree past its child runs.
   * A `workflow` step's child that can't start fails the step. A For-each item's leaves its dispatch
   * dead with the reason, for the step to count as a child that failed once the rest have finished.
   */
  async #dispatch(tree: ChildTree, ctx: StepHandlerContext, items: readonly ChildItem[], isolated: boolean, target?: string): Promise<StepHandlerOutcome> {
    const { run, workflow, limit } = tree
    let dispatches
    try {
      dispatches = this.#services.state.dispatches.reserve(items.map((item) => ({
        rootRunId: run.rootRunId,
        parentRunId: run.id,
        parentStepId: ctx.step.stepId,
        itemKey: item.key,
        fingerprint: hash(JSON.stringify({ workflowId: workflow.id, inputs: item.inputs })),
        childRunId: randomUUID(),
      })), limit)
    } catch (error) {
      return { status: 'failed', error: messageOf(error, 'The child run could not start.') }
    }
    if (!dispatches) {
      const error = items.length === 1 && items[0]!.key == null
        ? `Child run limit reached: ${limit} of ${limit} child runs started.`
        : `Child run limit reached: ${items.length} child runs would take the tree past ${limit}.`
      return { status: 'safety-rail', error }
    }
    const carried = await Promise.allSettled(dispatches.map((dispatch, index) => this.#startDispatch(run, ctx, dispatch, workflow, items[index]!, isolated, target)))
    const failures = carried.flatMap((result, index) => (result.status === 'rejected' ? [{ dispatch: dispatches[index]!, reason: result.reason as unknown }] : []))
    if (!failures.length) return { status: 'waiting-children' }
    if (ctx.signal.aborted) return cancelledOutcome
    if (ctx.def.kind !== 'for-each') return { status: 'failed', error: messageOf(failures[0]!.reason, 'The child run could not start.') }
    for (const { dispatch, reason } of failures) this.#services.state.dispatches.update(dispatch.callerKey, { state: 'terminal', error: messageOf(reason, 'The child run could not start.') })
    return { status: 'waiting-children' }
  }

  /**
   * Carries a reserved dispatch as far as a started run. An isolated child waits for its worktree first,
   * the one made for this dispatch already if there is one, and one the step names waits for that one.
   */
  async #startDispatch(run: RunRecord, ctx: StepHandlerContext, dispatch: Dispatch, workflow: LoadedWorkflow, item: ChildItem, isolated: boolean, target?: string): Promise<void> {
    const { state } = this.#services
    const { callerKey } = dispatch
    if (dispatch.state === 'reserved') {
      dispatch.worktreeId = isolated
        ? (await this.#services.isolate(run.worktreeId, ownerOf(run, ctx.def, item.key), ctx.signal)).worktreeId
        : target ? (await this.#services.named(run.worktreeId, target, ctx.signal)).worktreeId : run.worktreeId
      dispatch.state = 'worktree-ready'
      state.dispatches.update(callerKey, { state: dispatch.state, worktreeId: dispatch.worktreeId })
    }
    if (dispatch.state === 'worktree-ready') {
      if (!state.run(dispatch.childRunId)) {
        const parent = { runId: run.id, stepId: ctx.step.stepId, rootRunId: run.rootRunId, invocationKey: callerKey }
        this.#services.startChild({ id: dispatch.childRunId, worktreeId: dispatch.worktreeId!, workflow, inputs: item.inputs, parent, name: item.title })
      }
      dispatch.state = 'run-started'
      state.dispatches.update(callerKey, { state: dispatch.state })
    }
  }

  /** A run ended. When something started it, its dispatch is done and the step waiting on it may settle. */
  async finished(run: RunRecord): Promise<void> {
    if (!run.parentRunId || !run.parentStepId) return
    const dispatch = this.#services.state.dispatches.of(run.id)
    if (dispatch && dispatch.state !== 'terminal') this.#services.state.dispatches.update(dispatch.callerKey, { state: 'terminal' })
    await this.settle(run.parentRunId, run.parentStepId)
  }

  /**
   * Settles a step waiting on its child runs once they have all finished: done when they all are.
   * Otherwise a `workflow` step fails, and a For-each finishes with failures, which doesn't halt its run.
   * Does nothing while one is still going, or once the step has settled.
   */
  async settle(runId: string, stepId: string): Promise<void> {
    const { state } = this.#services
    const run = state.run(runId)
    const step = state.step(runId, stepId)
    const def = run?.def.steps.find((candidate) => candidate.id === stepId)
    if (!run || !step || !def || step.status !== 'waiting-children') return
    const dispatches = state.dispatches.list(runId, stepId)
    const children = dispatches.map((dispatch) => state.run(dispatch.childRunId))
    const unsettled = (child: RunRecord | undefined, index: number) => (child ? !TERMINAL_RUN.has(child.status) : dispatches[index]!.state !== 'terminal')
    if (!children.length || children.some(unsettled)) return
    const outcome = def.kind === 'for-each'
      ? this.#eachOutcome(run, step, dispatches, children)
      : children[0] ? this.#outcome(children[0]) : { status: 'failed' as const, error: dispatches[0]!.error ?? 'The child run is gone.' }
    await this.#services.persist(run, step, def, outcome)
    this.#services.tick(runId)
  }

  /** Each item's child as the output lists it. A dead dispatch's child failed, with the reason it's dead. */
  #eachOutcome(run: RunRecord, step: WorkflowStep, dispatches: readonly Dispatch[], children: readonly (RunRecord | undefined)[]): StepHandlerOutcome {
    const roster = retryRecord(step.inputs).roster ?? []
    const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }
    const listed = children.map((child, index): ForEachChild => {
      const dispatch = dispatches[index]!
      if (!child) {
        const title = roster.find((entry) => entry.key === dispatch.itemKey)?.title ?? dispatch.itemKey!
        const error = dispatch.error ?? 'The child run is gone.'
        return { key: dispatch.itemKey!, title, runId: dispatch.childRunId, worktreeId: dispatch.worktreeId ?? run.worktreeId, status: 'failed', outputs: {}, usage, error }
      }
      return { key: dispatch.itemKey!, title: child.name, ...childSummary(child) }
    })
    const done = listed.filter((child) => child.status === 'done').length
    const structured = { children: listed, total: listed.length, done, failed: listed.length - done } satisfies ForEachOutput
    if (done === listed.length) return { status: 'done', structured }
    return { status: 'completed-with-failures', error: `${structured.failed} of ${structured.total} child runs didn’t finish.`, structured }
  }

  #outcome(child: RunRecord): StepHandlerOutcome {
    const summary = childSummary(child, { result: runResult(child, this.#services.state.steps(child.id)) })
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
    return state.dispatches.list(runId).flatMap((dispatch) => {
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
