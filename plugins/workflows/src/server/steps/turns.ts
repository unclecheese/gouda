// What the steps that ask Claude share: the request a turn starts from and how a turn that didn't end
// ok reads as the step's outcome.
import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import type { TurnRequest, TurnResult } from '@gouda/plugin-agents/contract/turns.ts'
import { cancelledOutcome, type StepHandlerContext, type StepHandlerOutcome } from '../../contract.ts'

export type StepTurns = Pick<AgentsPlugin, 'executeTurn'>

/**
 * A turn for the step, in its own session or the one it continues, which stops with the step. A turn
 * that stops to ask a person something tells them, the way a gate does, and waits for their answer.
 */
export function turnRequest(ctx: StepHandlerContext, request: Pick<TurnRequest, 'prompt'> & Partial<TurnRequest>): TurnRequest {
  return {
    worktreeId: ctx.worktreeId,
    title: `${ctx.def.name} · ${ctx.run.name}`,
    origin: { kind: 'workflow', runId: ctx.run.id, stepId: ctx.step.stepId },
    signal: ctx.signal,
    onEvent: ({ event }) => {
      if (event.type === 'request' && event.resolution === undefined) ctx.needsYou()
    },
    ...request,
  }
}

/** A turn the budgets stopped: `refused` before Claude was asked, or over a limit once it ended, with what it said and the value it gave. */
export type OverBudget = { status: 'over-budget'; error: string; refused: boolean; text: string; structured: unknown; sessionId: string | undefined }

/**
 * Runs a turn for the step under its budgets and records what it spent against the step, however the
 * turn ended. A turn that went over a limit reads as over budget, unless it was cancelled.
 */
export async function takeTurn(agents: StepTurns, ctx: StepHandlerContext, request: Pick<TurnRequest, 'prompt'> & Partial<TurnRequest>): Promise<TurnResult | OverBudget> {
  const admission = ctx.reserveTurn()
  if (!admission.admitted) return { status: 'over-budget', error: admission.error, refused: true, text: '', structured: null, sessionId: request.sessionId }
  let turn: TurnResult | undefined
  try {
    turn = await agents.executeTurn({ ...turnRequest(ctx, request), onLateUsage: (usage) => admission.amend(usage) })
  } finally {
    // A turn that threw never said what it spent, so it gives its place under the budgets back.
    if (!turn) admission.release()
  }
  const over = admission.settle(turn.usage)
  return over && turn.status !== 'cancelled' ? { status: 'over-budget', error: over, refused: false, text: turn.text, structured: turn.structured, sessionId: turn.sessionId } : turn
}

/** A turn that didn't end ok, as the step's outcome. One that ended over a limit keeps what it put out. */
export function failedTurn(turn: TurnResult | OverBudget): StepHandlerOutcome {
  if (turn.status === 'cancelled') return cancelledOutcome
  if (turn.status === 'over-budget') {
    return { status: 'safety-rail', error: turn.error, result: turn.text || undefined, structured: turn.structured ?? undefined, sessionId: turn.sessionId }
  }
  return { status: 'failed', error: turn.error ?? `Claude's turn ended ${turn.status}.`, result: turn.text || undefined, sessionId: turn.sessionId }
}
