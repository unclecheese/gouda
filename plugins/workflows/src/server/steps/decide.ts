import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import type { StepHandler, WorkflowStepDef } from '../../contract.ts'
import { upstreamMaterial } from './agent.ts'

const VERDICT_SCHEMA = {
  type: 'object',
  properties: { verdict: { type: 'string' } },
  required: ['verdict'],
  additionalProperties: true,
}

/**
 * `decide`: one Claude turn asked for a verdict, by default `{verdict: string}`, in the step's own
 * session. Which branch the verdict picks is the runner's business, once the step is done.
 */
export function decideStep(agents: Pick<AgentsPlugin, 'executeTurn'>): StepHandler {
  return async (ctx) => {
    if (!ctx.renderedPrompt.trim()) return { status: 'failed', error: 'The step has no prompt to send.' }
    const turn = await agents.executeTurn({
      worktreeId: ctx.run.worktreeId,
      prompt: ctx.renderedPrompt,
      schema: ctx.def.schema ?? VERDICT_SCHEMA,
      context: upstreamMaterial(ctx),
      sessionId: ctx.step.sessionId ?? undefined,
      title: `${ctx.def.name} · ${ctx.run.name}`,
      origin: { kind: 'workflow', runId: ctx.run.id, stepId: ctx.step.stepId },
      signal: ctx.signal,
    })
    if (turn.status === 'cancelled') return { status: 'cancelled', error: 'Step cancelled.' }
    if (turn.status !== 'ok') return { status: 'failed', error: turn.error ?? `Claude's turn ended ${turn.status}.`, result: turn.text || undefined, sessionId: turn.sessionId }
    const data = { result: turn.text, structured: turn.structured, sessionId: turn.sessionId }
    if (typeof verdictOf(turn.structured) !== 'string') return { ...data, status: 'failed', error: `Decision '${ctx.def.name}' returned no verdict.` }
    return { ...data, status: 'done' }
  }
}

const verdictOf = (structured: unknown): unknown =>
  structured && typeof structured === 'object' ? (structured as { verdict?: unknown }).verdict : undefined

/** The step a decision's verdict leads to: its own branch, else the default one, else none. */
export function chosenBranch(def: WorkflowStepDef, structured: unknown): string | undefined {
  const verdict = verdictOf(structured)
  const branches = def.branches ?? {}
  return (typeof verdict === 'string' && Object.hasOwn(branches, verdict) ? branches[verdict] : undefined) ?? branches.default
}

export const unmatchedVerdict = (def: WorkflowStepDef, structured: unknown): string =>
  `Decision '${def.name}' produced unmatched verdict '${String(verdictOf(structured))}' and has no default branch.`
