import type { StepHandler } from '../../contract.ts'

/**
 * Where `checks-green` and `ci-loop` read a worktree's pull request checks, null when there is nothing
 * to check. `failingChecks` is '' when all are green and lists every other check otherwise, still
 * running or not. `checkStates` lists the red ones apart from those still running.
 */
export type ChecksSource = {
  failingChecks(worktreeId: string): Promise<string | null>
  checkStates(worktreeId: string): Promise<{ failed: string; pending: string } | null>
}

/**
 * `gate-policy`: asks the policy for a verdict and fails the run when it says no. The verdict is
 * read here, never taken from an earlier step's output, so a step claiming CI is green can't pass it.
 */
export function policyStep(checks: ChecksSource): StepHandler {
  return async (ctx) => {
    if (ctx.def.policy !== 'checks-green') return { status: 'failed', error: `Unknown policy '${ctx.def.policy ?? ''}'.` }
    const failing = await checks.failingChecks(ctx.run.worktreeId)
    if (failing === '') return { status: 'done', result: { pass: true } }
    return { status: 'failed', error: failing == null ? 'No PR/checks to verify.' : `Failing checks:\n${failing}` }
  }
}
