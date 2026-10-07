import { setTimeout as sleep } from 'node:timers/promises'
import { cancelledOutcome, type StepHandler } from '../../contract.ts'
import type { ChecksSource } from './policy.ts'
import { failedTurn, turnRequest, type StepTurns } from './turns.ts'

export const DEFAULT_CI_ITERATIONS = 3
export const MAX_CI_ITERATIONS = 8
export const DEFAULT_CHECKS_POLL_MS = 15_000

const FALLBACK_PROMPT = 'Fix the failing CI checks, then commit and push.'

/** The checks once none is still running, null when there are none, or undefined when stopped while waiting. */
async function settledChecks(checks: ChecksSource, worktreeId: string, pollMs: number, signal: AbortSignal) {
  for (;;) {
    const states = await checks.checkStates(worktreeId)
    if (!states?.pending) return states
    try {
      await sleep(pollMs, undefined, { signal })
    } catch {
      return undefined
    }
  }
}

/**
 * `ci-loop`: waits for the pull request's checks to finish and, while any finished red, sends those
 * to Claude with the step's prompt, every round in the same session. Green ends it done. Running out
 * of iterations stops it at a limit rather than failing it. The iteration and session are saved as
 * it goes, so a step picked back up continues the count and the conversation.
 */
export function ciLoopStep(checks: ChecksSource, agents: StepTurns, options: { pollMs?: number } = {}): StepHandler {
  const pollMs = options.pollMs ?? DEFAULT_CHECKS_POLL_MS
  return async (ctx) => {
    const max = Math.min(ctx.def.maxIterations ?? DEFAULT_CI_ITERATIONS, MAX_CI_ITERATIONS)
    const prompt = ctx.renderedPrompt.trim() || FALLBACK_PROMPT
    let iteration = ctx.step.iteration
    let sessionId = ctx.step.sessionId ?? undefined
    for (;;) {
      if (ctx.signal.aborted) return cancelledOutcome
      const states = await settledChecks(checks, ctx.run.worktreeId, pollMs, ctx.signal)
      if (states === undefined) return cancelledOutcome
      if (states === null) return { status: 'failed', error: 'No checks to poll (no PR?).', sessionId }
      if (!states.failed) return { status: 'done', result: { green: true, iterations: iteration }, sessionId }
      if (iteration >= max) return { status: 'safety-rail', error: `Safety rail: ${max} fix iterations exhausted.`, sessionId }
      iteration += 1
      ctx.checkpoint({ iteration })
      const turn = await agents.executeTurn(turnRequest(ctx, { prompt: `${prompt}\n\nFailing checks:\n${states.failed}`, sessionId }))
      sessionId = turn.sessionId
      ctx.checkpoint({ sessionId })
      if (turn.status !== 'ok') return failedTurn(turn)
    }
  }
}
