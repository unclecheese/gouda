import { runBudgetReached } from './budgets.ts'
import { successorSteps, unreachableSteps } from './graph.ts'
import { RETRYABLE_RUN, RETRYABLE_STEP, TERMINAL_RUN } from '../../statuses.ts'
import type { RosterEntry } from '../roster.ts'
import type { RunRecord } from '../store.ts'
import type { RunState } from './state.ts'

/** A retry names every run it brought back, the one asked for first. */
export type RetryOutcome = { outcome: 'retried'; runIds: string[] } | { outcome: 'not-found' } | { outcome: 'refused'; error: string }

/** A prompt to retry an agent step with, and how to tell whether a step's kind runs an agent. */
export type EditedPrompt = { prompt: string; runsAgent(kind: string): boolean }

/** A run a retry picks back up: from its halted step, or with none, from the steps its ending interrupted. */
type Reopening = { run: RunRecord; stepId: string | null }

/**
 * What a step keeps of its record when it starts again, after a retry or a restart: the prompt it was
 * first given, and a For-each step's roster, frozen the first time it ran.
 */
export function retryRecord(inputs: unknown): { originalPrompt?: string; roster?: RosterEntry[] } {
  const record = inputs as { originalPrompt?: unknown; roster?: unknown } | null
  return {
    ...(typeof record?.originalPrompt === 'string' ? { originalPrompt: record.originalPrompt } : {}),
    ...(Array.isArray(record?.roster) ? { roster: record.roster as RosterEntry[] } : {}),
  }
}

/** Why the run can't pick back up as the reopening says, or null when it can. */
function refusal(state: RunState, { run, stepId }: Reopening, now: number): string | null {
  if (!RETRYABLE_RUN.has(run.status) && (stepId != null || run.status !== 'cancelled')) return `A ${run.status} run cannot be retried.`
  const status = stepId == null ? undefined : state.step(run.id, stepId)?.status
  if (status && !RETRYABLE_STEP.has(status)) return `Select a failed step to retry; this step is ${status}.`
  if (run.deadlineAt != null && run.deadlineAt <= now) return 'The original workflow deadline has expired. Start a fresh run.'
  return null
}

/**
 * The steps a reopening runs again from scratch: those after a step that finished with failures, which
 * ran on what it put out and run again on what it puts out next.
 */
function freshSteps(state: RunState, { run, stepId }: Reopening): Set<string> {
  const failures = stepId != null && state.step(run.id, stepId)?.status === 'completed-with-failures'
  return failures ? successorSteps(run.def, stepId) : new Set()
}

/** The step a run that ended stopped on: the one that halted it, else one that finished with failures. */
function stoppedStep(state: RunState, runId: string): string | null {
  const rows = state.steps(runId).filter((row) => RETRYABLE_STEP.has(row.status))
  return (rows.find((row) => row.status !== 'completed-with-failures') ?? rows[0])?.stepId ?? null
}

/**
 * The child runs a reopening brings back with it, and theirs: each one that ended without finishing,
 * started by a step the reopening puts back to pending, or with `cancelledOnly`, each the halt
 * cancelled. A done child stays done, and a step run again from scratch starts new ones.
 */
function childReopenings(state: RunState, reopening: Reopening, seen: Set<string>, cancelledOnly = false): Reopening[] {
  const { run, stepId } = reopening
  const fresh = freshSteps(state, reopening)
  const reopened = new Set(state.steps(run.id)
    .filter((row) => (row.stepId === stepId || row.status === 'cancelled') && !fresh.has(row.stepId))
    .map((row) => row.stepId))
  return state.dispatches.list(run.id).flatMap((dispatch) => {
    const child = reopened.has(dispatch.parentStepId) ? state.run(dispatch.childRunId) : undefined
    if (!child || seen.has(child.id) || child.status === 'done' || !TERMINAL_RUN.has(child.status)) return []
    if (cancelledOnly && child.status !== 'cancelled') return []
    seen.add(child.id)
    const reopening = { run: child, stepId: stoppedStep(state, child.id) }
    return [reopening, ...childReopenings(state, reopening, seen)]
  })
}

/**
 * The runs above `run` that ended with it: its parent when the step that started it failed or finished
 * with failures, and so on up, each with the child runs the halt cancelled beside this one. A sibling
 * that ended on its own stays as it is, for its own retry.
 */
function ancestorReopenings(state: RunState, run: RunRecord, seen: Set<string>): Reopening[] {
  const parent = run.parentRunId ? state.run(run.parentRunId) : undefined
  const step = parent && run.parentStepId ? state.step(parent.id, run.parentStepId) : undefined
  if (!parent || !step || seen.has(parent.id) || !TERMINAL_RUN.has(parent.status) || !RETRYABLE_STEP.has(step.status)) return []
  seen.add(parent.id)
  const reopening = { run: parent, stepId: step.stepId }
  return [reopening, ...childReopenings(state, reopening, seen, true), ...ancestorReopenings(state, parent, seen)]
}

/**
 * Puts a run back to running from where the reopening says. A step run again from scratch forgets the
 * roster it froze and the child runs it started, keeping only the prompt it was first given.
 */
function reopen(state: RunState, reopening: Reopening): void {
  const { run, stepId } = reopening
  const rows = state.steps(run.id)
  const revived = stepId == null ? new Set<string>() : unreachableSteps(run.def, new Set([stepId]))
  const fresh = freshSteps(state, reopening)
  for (const row of rows) {
    if (fresh.has(row.stepId) && row.status !== 'pending') {
      const { originalPrompt } = retryRecord(row.inputs)
      state.setStep(row.id, { status: 'pending', error: null, iteration: 0, waitingSince: null, inputs: originalPrompt == null ? null : { originalPrompt } })
      state.turns.retire(run.id, row.stepId)
      state.dispatches.retire(run.id, row.stepId)
    } else if (row.stepId === stepId) {
      // A fresh allowance of iterations, in the same session, for a step that loops, of waiting, and of its own budget.
      state.setStep(row.id, { status: 'pending', error: null, iteration: 0, waitingSince: null })
      state.turns.retire(run.id, row.stepId)
    } else if ((row.status === 'skipped' && revived.has(row.stepId)) || row.status === 'cancelled') {
      state.setStep(row.id, { status: 'pending', error: null })
    }
  }
  state.setRun(run.id, { status: 'running', error: null })
  const dispatch = state.dispatches.of(run.id)
  if (dispatch?.state === 'terminal') state.dispatches.update(dispatch.callerKey, { state: 'run-started' })
}

/**
 * Puts a failed step back to pending and the run back to running. The steps skipped only because of
 * it come back with it, and so does work the halt interrupted. A done step stays done. The caller
 * ticks every run it names.
 *
 * Child runs come back with the steps that started them, each from its own failed step, and the runs
 * above come back with this one, each from the step that waits on it, so a retry anywhere in a tree
 * carries the whole tree on. When any of them can't be retried, none is.
 *
 * An edited prompt replaces the step's prompt in the run's frozen definition, and the step's record
 * keeps the one it was first given.
 */
export function retryStep(state: RunState, runId: string, stepId: string, edited?: EditedPrompt, now = Date.now()): RetryOutcome {
  const run = state.run(runId)
  const step = state.step(runId, stepId)
  if (!run || !step) return { outcome: 'not-found' }
  const target = { run, stepId }
  const own = refusal(state, target, now)
  if (own) return { outcome: 'refused', error: own }
  if (edited && !edited.runsAgent(step.kind)) return { outcome: 'refused', error: 'Only a step that runs an agent takes an edited prompt.' }
  const spent = runBudgetReached(state, run)
  if (spent) return { outcome: 'refused', error: spent }
  const seen = new Set([run.id])
  const children = childReopenings(state, target, seen)
  const others = [...children, ...ancestorReopenings(state, run, seen)]
  for (const other of others) {
    const refused = refusal(state, other, now) ?? runBudgetReached(state, other.run)
    if (refused) return { outcome: 'refused', error: `${children.includes(other) ? 'Child run' : 'Run'} '${other.run.name}': ${refused}` }
  }

  if (edited) {
    const originalPrompt = retryRecord(step.inputs).originalPrompt ?? run.def.steps.find((def) => def.id === stepId)?.prompt ?? ''
    state.setStep(step.id, { inputs: { ...(step.inputs as object | null), originalPrompt } })
    state.setRun(runId, { def: { ...run.def, steps: run.def.steps.map((def) => (def.id === stepId ? { ...def, prompt: edited.prompt } : def)) } })
  }
  for (const reopening of [target, ...others]) reopen(state, reopening)
  return { outcome: 'retried', runIds: [run.id, ...others.map((other) => other.run.id)] }
}
