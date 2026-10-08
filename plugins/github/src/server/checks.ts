import type { Check } from '../contract.ts'

const GREEN = new Set(['success', 'neutral', 'skipped'])
// A check run that is queued or running, or a status context still waiting on its result.
const PENDING = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending', 'expected'])

const isGreen = (check: Check) => GREEN.has((check.status ?? '').toLowerCase())
const isPending = (check: Check) => check.status == null || PENDING.has(check.status.toLowerCase())
const line = (check: Check) => `- ${check.name}: ${check.status ?? 'PENDING'}${check.url ? ` (${check.url})` : ''}`

/**
 * A pull request's checks as a workflow step reads them: the commit they ran on, how many there are,
 * and a line per check that isn't green, all together and split into those that finished red and
 * those still running. A pull request whose checks haven't registered yet has none, which is not the
 * same as green.
 */
export type CheckStates = { headSha: string | null; count: number; failing: string; failed: string; pending: string }

export function checkStates(checks: readonly Check[], headSha: string | null): CheckStates {
  const lines = (keep: (check: Check) => boolean) => checks.filter(keep).map(line).join('\n')
  return {
    headSha,
    count: checks.length,
    failing: lines((check) => !isGreen(check)),
    failed: lines((check) => !isGreen(check) && !isPending(check)),
    pending: lines(isPending),
  }
}
