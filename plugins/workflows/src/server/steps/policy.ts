import { messageOf } from '@gouda/ui/errors.ts'
import { cancelledOutcome, type ChecksGateOutput, type ChecksWaitProgress, type StepHandler, type StepHandlerContext, type StepHandlerOutcome } from '../../contract.ts'
import type { ChecksWatch } from '../triggers/service.ts'

/**
 * A pull request's checks: the commit they ran on, how many there are, and a line per check that
 * isn't green, all together and split into those that finished red and those still running, and
 * every check's name by how it stands.
 */
export type CheckStates = {
  headSha: string | null
  count: number
  failing: string
  failed: string
  pending: string
  checks: { passed: string[]; failed: string[]; pending: string[] }
}

/** Where `checks-green` and `ci-loop` read a worktree's pull request checks, null when it has no pull request. */
export type ChecksSource = { checkStates(worktreeId: string): Promise<CheckStates | null> }

/** Hears each time a worktree's watched checks have all finished on its head commit. Returns the way to stop. */
export type ChecksSettledListener = (worktreeId: string, listener: () => void) => () => void

export const DEFAULT_GATE_WAIT_MINUTES = 60
export const DEFAULT_GATE_POLL_MS = 60_000
export const DEFAULT_GATE_GRACE_MS = 180_000

export type PolicyOptions = {
  /** How often a waiting gate reads checks that nothing has said settled. */
  pollMs?: number
  /** How long a waiting gate gives a pull request, or a new head commit, to show checks. */
  graceMs?: number
}

const NO_PULL = 'No pull request is linked.'
const NO_CHECKS = 'The pull request has no checks.'
export const REAUTH = "GitHub turned down Gouda's sign-in. Reconnect GitHub."

const verdict = (states: CheckStates, pass: boolean): ChecksGateOutput => ({ pass, headSha: states.headSha, checks: states.checks })
const passed = (states: CheckStates): StepHandlerOutcome => ({ status: 'done', result: verdict(states, true) })
const failing = (states: CheckStates, lines: string): StepHandlerOutcome =>
  ({ status: 'failed', error: `Failing checks:\n${lines}`, result: verdict(states, false) })
const minutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`

/**
 * `gate-policy`: asks the policy for a verdict and fails the run when it says no. The verdict is
 * read here, never taken from an earlier step's output, so a step claiming CI is green can't pass it.
 */
export function policyStep(checks: ChecksSource & ChecksWatch, settled: ChecksSettledListener, options: PolicyOptions = {}): StepHandler {
  return async (ctx) => {
    if (ctx.def.policy !== 'checks-green') return { status: 'failed', error: `Unknown policy '${ctx.def.policy ?? ''}'.` }
    return ctx.def.wait === false ? checkOnce(checks, ctx.run.worktreeId) : waitForChecks(checks, settled, options, ctx)
  }
}

async function checkOnce(checks: ChecksSource, worktreeId: string): Promise<StepHandlerOutcome> {
  const states = await checks.checkStates(worktreeId)
  if (!states) return { status: 'failed', error: NO_PULL }
  if (!states.count) return { status: 'failed', error: NO_CHECKS }
  return states.failing ? failing(states, states.failing) : passed(states)
}

/**
 * Waits for the checks on the pull request's head commit to finish, then passes if every one is
 * green. It reads them when the watch says they settled, or each poll otherwise, and gives up on
 * running checks `wait_minutes` after it started waiting, counted from the checkpoint so a restart
 * carries the clock on. A pull request, and each new head commit, gets a grace to show checks, counted
 * afresh after a restart since pull requests are linked again once the service is up. A failed read
 * is tried again until the limit, except a sign-in GitHub turned down, which no wait mends.
 */
async function waitForChecks(checks: ChecksSource & ChecksWatch, settled: ChecksSettledListener, options: PolicyOptions, ctx: StepHandlerContext): Promise<StepHandlerOutcome> {
  const pollMs = options.pollMs ?? DEFAULT_GATE_POLL_MS
  const graceMs = options.graceMs ?? DEFAULT_GATE_GRACE_MS
  const limit = ctx.def.waitMinutes ?? DEFAULT_GATE_WAIT_MINUTES
  const worktreeId = ctx.run.worktreeId
  const waitingSince = ctx.step.waitingSince ?? Date.now()
  if (ctx.step.waitingSince == null) ctx.checkpoint({ waitingSince })
  const deadline = waitingSince + limit * 60_000
  let graceFrom = Date.now()
  let head: string | null = null
  let last: CheckStates | null = null
  let readError: unknown
  // Set when the checks settle while they're being read, so the wait after that read is skipped.
  let woken = false
  let wake = () => {}
  const unwatch = checks.watchChecks(worktreeId)
  const stopListening = settled(worktreeId, () => {
    woken = true
    wake()
  })
  try {
    for (;;) {
      woken = false
      let states: CheckStates | null | undefined
      try {
        states = await checks.checkStates(worktreeId)
        readError = undefined
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'reauth') return { status: 'failed', error: REAUTH }
        readError = error
      }
      if (ctx.signal.aborted) return cancelledOutcome
      const now = Date.now()
      if (states !== undefined) {
        last = states
        if (states?.headSha && head && states.headSha !== head) graceFrom = now
        head = states?.headSha ?? head
        if (states?.count && !states.pending) return states.failed ? failing(states, states.failed) : passed(states)
        if (states) ctx.emit({ at: now, event: progress(states, now - waitingSince) })
      }
      // Running checks, or GitHub failing to say, wait until the limit; no pull request or no checks wait out the grace.
      const until = last?.count || readError !== undefined ? deadline : graceFrom + graceMs
      if (now >= until) return timedOut(limit, last, readError)
      if (woken) continue
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          ctx.signal.removeEventListener('abort', done)
          wake = () => {}
          resolve()
        }
        const timer = setTimeout(done, Math.min(pollMs, until - now))
        ctx.signal.addEventListener('abort', done)
        wake = done
      })
      if (ctx.signal.aborted) return cancelledOutcome
    }
  } finally {
    stopListening()
    unwatch()
  }
}

const progress = (states: CheckStates, waitedMs: number): ChecksWaitProgress => ({
  type: 'checks',
  headSha: states.headSha,
  running: states.checks.pending.length,
  passed: states.checks.passed.length,
  failed: states.checks.failed.length,
  waitedMs,
})

function timedOut(limit: number, last: CheckStates | null, readError: unknown): StepHandlerOutcome {
  const within = `Checks didn't finish within ${minutes(limit)}`
  if (readError !== undefined) return { status: 'failed', error: `${within}, and GitHub couldn't be read: ${messageOf(readError, 'no answer')}` }
  if (!last) return { status: 'failed', error: NO_PULL }
  if (!last.count) return { status: 'failed', error: NO_CHECKS }
  return { status: 'failed', error: `${within}. Still running:\n${last.pending}`, result: verdict(last, false) }
}
