import type { StepHandler } from '../../contract.ts'

/**
 * A pull request's checks: the commit they ran on, how many there are, and a line per check that
 * isn't green, all together and split into those that finished red and those still running.
 */
export type CheckStates = { headSha: string | null; count: number; failing: string; failed: string; pending: string }

/** Where `checks-green` and `ci-loop` read a worktree's pull request checks, null when it has no pull request. */
export type ChecksSource = { checkStates(worktreeId: string): Promise<CheckStates | null> }

/**
 * `gate-policy`: asks the policy for a verdict and fails the run when it says no. The verdict is
 * read here, never taken from an earlier step's output, so a step claiming CI is green can't pass it.
 */
export function policyStep(checks: ChecksSource): StepHandler {
  return async (ctx) => {
    if (ctx.def.policy !== 'checks-green') return { status: 'failed', error: `Unknown policy '${ctx.def.policy ?? ''}'.` }
    const states = await checks.checkStates(ctx.run.worktreeId)
    if (!states) return { status: 'failed', error: 'No pull request to check.' }
    if (!states.count) return { status: 'failed', error: 'The pull request has no checks.' }
    if (states.failing) return { status: 'failed', error: `Failing checks:\n${states.failing}` }
    return { status: 'done', result: { pass: true } }
  }
}
