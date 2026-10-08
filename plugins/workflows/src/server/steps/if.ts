import type { IfOutput, StepHandler } from '../../contract.ts'
import { evaluateCondition } from '../conditions.ts'

/** `if`: weighs its condition over the run's inputs and earlier steps' values. The runner takes the branch its verdict names. */
export const ifStep: StepHandler = async (ctx) => {
  if (!ctx.def.condition) return { status: 'failed', error: 'The step has no condition.' }
  const { matched, checks } = evaluateCondition(ctx.def.condition, { inputs: ctx.inputs, steps: ctx.values })
  return { status: 'done', structured: { matched, verdict: matched ? 'true' : 'otherwise', checks } satisfies IfOutput }
}
