import type { StepHandler } from '../../contract.ts'

/** A gate waits for a person to answer it, or passes straight through when the run is autonomous. */
export const humanGate: StepHandler = async (ctx) =>
  ctx.run.posture === 'autonomous' ? { status: 'done', result: { approved: 'autonomous' } } : { status: 'waiting-gate' }
