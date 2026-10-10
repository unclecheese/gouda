import { setTimeout as sleep } from 'node:timers/promises'
import { messageOf } from '@gouda/ui/errors.ts'
import { cancelledOutcome, type StepHandler } from '../../contract.ts'
import { REAUTH, type CheckStates, type ChecksSource } from './policy.ts'
import { failedTurn, takeTurn, type StepTurns } from './turns.ts'

export const DEFAULT_CI_ITERATIONS = 3
export const MAX_CI_ITERATIONS = 8
export const DEFAULT_CHECKS_POLL_MS = 15_000
export const DEFAULT_CHECKS_GRACE_MS = 120_000

const FALLBACK_PROMPT = 'Fix the failing CI checks, then commit and push.'
const UNCHANGED = 'The checks are unchanged since the last fix: nothing new reached the pull request.'

export type CiLoopOptions = { pollMs?: number; graceMs?: number }

type Wait = { pollMs: number; graceMs: number; signal: AbortSignal; staleSha: string | null | undefined }

/**
 * The checks once they have settled, null when there is no pull request, or undefined when stopped
 * while waiting. Checks still running are waited on, and so are checks the pull request doesn't have
 * yet. After a fix they are waited on until the head moves on from `staleSha`, the commit the last
 * failures came from. Waiting for checks to appear, or for the head to move, gives up after the grace
 * period: no checks then reads as green, and an unmoved head as the same checks again. A failed read
 * is tried again until then, except a sign-in GitHub turned down, which no wait mends.
 */
async function settledChecks(checks: ChecksSource, worktreeId: string, wait: Wait): Promise<{ states: CheckStates; unchanged: boolean } | null | undefined> {
  const deadline = Date.now() + wait.graceMs
  for (;;) {
    let states: CheckStates | null | undefined
    try {
      states = await checks.checkStates(worktreeId)
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'reauth' || Date.now() >= deadline) throw error
    }
    if (states === null) return null
    const late = Date.now() >= deadline
    const moved = wait.staleSha === undefined || states?.headSha !== wait.staleSha
    if (states && !moved && late) return { states, unchanged: true }
    if (states && moved && !states.pending && (states.count || late)) return { states, unchanged: false }
    try {
      await sleep(wait.pollMs, undefined, { signal: wait.signal })
    } catch {
      return undefined
    }
  }
}

/**
 * `ci-loop`: waits for the pull request's checks to settle and, while any finished red, sends those
 * to Claude with the step's prompt, every round in the same session. Green ends it done. Running out
 * of iterations stops it at a limit rather than failing it. The iteration and session are saved as
 * it goes, so a step picked back up continues the count and the conversation.
 */
export function ciLoopStep(checks: ChecksSource, agents: StepTurns, options: CiLoopOptions = {}): StepHandler {
  const pollMs = options.pollMs ?? DEFAULT_CHECKS_POLL_MS
  const graceMs = options.graceMs ?? DEFAULT_CHECKS_GRACE_MS
  return async (ctx) => {
    const max = Math.min(ctx.def.maxIterations ?? DEFAULT_CI_ITERATIONS, MAX_CI_ITERATIONS)
    const prompt = ctx.renderedPrompt.trim() || FALLBACK_PROMPT
    let iteration = ctx.step.iteration
    let sessionId = ctx.step.sessionId ?? undefined
    let staleSha: string | null | undefined
    for (;;) {
      if (ctx.signal.aborted) return cancelledOutcome
      let settled
      try {
        settled = await settledChecks(checks, ctx.run.worktreeId, { pollMs, graceMs, signal: ctx.signal, staleSha })
      } catch (error) {
        const reauth = (error as { code?: unknown } | null)?.code === 'reauth'
        return { status: 'failed', error: reauth ? REAUTH : `GitHub couldn't be read: ${messageOf(error, 'no answer')}`, sessionId }
      }
      if (settled === undefined) return cancelledOutcome
      if (settled === null) return { status: 'failed', error: 'No pull request to fix.', sessionId }
      const { states, unchanged } = settled
      if (!states.failed) return { status: 'done', result: { green: true, iterations: iteration }, sessionId }
      if (iteration >= max) return { status: 'safety-rail', error: `Safety rail: ${max} fix iterations exhausted.`, sessionId }
      iteration += 1
      ctx.checkpoint({ iteration })
      staleSha = states.headSha
      const asked = [prompt, ...(unchanged ? [UNCHANGED] : []), `Failing checks:\n${states.failed}`].join('\n\n')
      const turn = await takeTurn(agents, ctx, { prompt: asked, sessionId })
      // A round the budget refused never ran.
      if (turn.status === 'over-budget' && turn.refused) ctx.checkpoint({ iteration: iteration - 1 })
      sessionId = turn.sessionId
      ctx.checkpoint({ sessionId })
      if (turn.status !== 'ok') return failedTurn(turn)
    }
  }
}
