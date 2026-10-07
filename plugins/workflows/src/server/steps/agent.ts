import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import type { StepHandler, StepHandlerContext } from '../../contract.ts'

/** What Claude reads after a step's prompt: with `inputs = "append"`, each incoming edge's output. 'template' and 'none' add nothing. */
export const upstreamMaterial = (ctx: StepHandlerContext) =>
  (ctx.def.inputs ?? 'append') === 'append' ? ctx.upstream.map((step) => ({ label: `Output of ${step.name}`, content: step.output })) : []

/**
 * `agent`: one Claude turn in the step's own session, which the Agent tool lists as the workflow's.
 * A step that already has a session, because it is being retried, continues it. Its output is
 * Claude's final message, or the value of its json block when the step has a schema.
 */
export function agentStep(agents: Pick<AgentsPlugin, 'executeTurn'>): StepHandler {
  return async (ctx) => {
    if (!ctx.renderedPrompt.trim()) return { status: 'failed', error: 'The step has no prompt to send.' }
    const turn = await agents.executeTurn({
      worktreeId: ctx.run.worktreeId,
      prompt: ctx.renderedPrompt,
      schema: ctx.def.schema,
      context: upstreamMaterial(ctx),
      sessionId: ctx.step.sessionId ?? undefined,
      title: `${ctx.def.name} · ${ctx.run.name}`,
      origin: { kind: 'workflow', runId: ctx.run.id, stepId: ctx.step.stepId },
      signal: ctx.signal,
    })
    if (turn.status === 'cancelled') return { status: 'cancelled', error: 'Step cancelled.' }
    if (turn.status === 'ok' && !ctx.def.schema) return { status: 'done', result: turn.text, sessionId: turn.sessionId, handoff: turn.text }
    if (turn.status === 'ok') return { status: 'done', result: turn.text, structured: turn.structured, sessionId: turn.sessionId, handoff: JSON.stringify(turn.structured, null, 2) }
    return { status: 'failed', error: turn.error ?? `Claude's turn ended ${turn.status}.`, result: turn.text || undefined, sessionId: turn.sessionId }
  }
}
