import type { StepHandler, StepHandlerContext } from '../../contract.ts'
import { failedTurn, turnRequest, type StepTurns } from './turns.ts'

/** What Claude reads after a step's prompt: with `inputs = "append"`, each incoming edge's output. 'template' and 'none' add nothing. */
export const upstreamMaterial = (ctx: StepHandlerContext) =>
  (ctx.def.inputs ?? 'append') === 'append' ? ctx.upstream.map((step) => ({ label: `Output of ${step.name}`, content: step.output })) : []

/**
 * `agent`: one Claude turn in the step's own session, which the Agent tool lists as the workflow's.
 * A step that already has a session, because it is being retried, continues it. Its output is
 * Claude's final message, or the value of its json block when the step has a schema.
 */
export function agentStep(agents: StepTurns): StepHandler {
  return async (ctx) => {
    if (!ctx.renderedPrompt.trim()) return { status: 'failed', error: 'The step has no prompt to send.' }
    const turn = await agents.executeTurn(turnRequest(ctx, {
      prompt: ctx.renderedPrompt,
      schema: ctx.def.schema,
      context: upstreamMaterial(ctx),
      sessionId: ctx.step.sessionId ?? undefined,
    }))
    if (turn.status !== 'ok') return failedTurn(turn)
    if (!ctx.def.schema) return { status: 'done', result: turn.text, sessionId: turn.sessionId, handoff: turn.text }
    return { status: 'done', result: turn.text, structured: turn.structured, sessionId: turn.sessionId, handoff: JSON.stringify(turn.structured, null, 2) }
  }
}
