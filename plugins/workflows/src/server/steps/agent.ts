import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import type { StepHandler } from '../../contract.ts'

/**
 * `agent`: one Claude turn in the step's own session, which the Agent tool lists as the workflow's.
 * A step that already has a session, because it is being retried, continues it. Its output is
 * Claude's final message.
 */
export function agentStep(agents: Pick<AgentsPlugin, 'executeTurn'>): StepHandler {
  return async (ctx) => {
    if (!ctx.renderedPrompt.trim()) return { status: 'failed', error: 'The step has no prompt to send.' }
    const turn = await agents.executeTurn({
      worktreeId: ctx.run.worktreeId,
      prompt: ctx.renderedPrompt,
      sessionId: ctx.step.sessionId ?? undefined,
      title: `${ctx.def.name} · ${ctx.run.name}`,
      origin: { kind: 'workflow', runId: ctx.run.id, stepId: ctx.step.stepId },
      signal: ctx.signal,
    })
    if (turn.status === 'cancelled') return { status: 'cancelled', error: 'Step cancelled.' }
    if (turn.status === 'ok') return { status: 'done', result: turn.text, sessionId: turn.sessionId, handoff: turn.text }
    return { status: 'failed', error: turn.error ?? `Claude's turn ended ${turn.status}.`, result: turn.text || undefined, sessionId: turn.sessionId }
  }
}
