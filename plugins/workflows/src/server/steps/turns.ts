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
    worktreeId: ctx.run.worktreeId,
    title: `${ctx.def.name} · ${ctx.run.name}`,
    origin: { kind: 'workflow', runId: ctx.run.id, stepId: ctx.step.stepId },
    signal: ctx.signal,
    onEvent: ({ event }) => {
      if (event.type === 'request' && event.resolution === undefined) ctx.needsYou()
    },
    ...request,
  }
}

/** Runs a turn for the step and records what it spent against the step, however the turn ended. */
export async function takeTurn(agents: StepTurns, ctx: StepHandlerContext, request: Pick<TurnRequest, 'prompt'> & Partial<TurnRequest>): Promise<TurnResult> {
  const turn = await agents.executeTurn(turnRequest(ctx, request))
  ctx.recordUsage(turn.usage)
  return turn
}

/** A turn that didn't end ok, as the step's outcome. */
export const failedTurn = (turn: TurnResult): StepHandlerOutcome =>
  turn.status === 'cancelled'
    ? cancelledOutcome
    : { status: 'failed', error: turn.error ?? `Claude's turn ended ${turn.status}.`, result: turn.text || undefined, sessionId: turn.sessionId }
