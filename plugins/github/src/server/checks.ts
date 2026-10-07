import type { Check } from '../contract.ts'

const GREEN = new Set(['success', 'neutral', 'skipped'])
// A check run that is queued or running, or a status context still waiting on its result.
const PENDING = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending', 'expected'])

const isGreen = (check: Check) => GREEN.has((check.status ?? '').toLowerCase())
const isPending = (check: Check) => check.status == null || PENDING.has(check.status.toLowerCase())
const line = (check: Check) => `- ${check.name}: ${check.status ?? 'PENDING'}${check.url ? ` (${check.url})` : ''}`

/**
 * A pull request's checks as `checks-green` reads them: '' when every check is green, a line per
 * check that isn't, or null when there are none. A pull request whose checks haven't registered yet
 * is not a green one, and neither is one whose checks are still running.
 */
export function failingChecks(checks: readonly Check[]): string | null {
  if (!checks.length) return null
  return checks.filter((check) => !isGreen(check)).map(line).join('\n')
}

/** The checks that finished red and those still running, each a line per check, or '' when there are none. */
export type CheckStates = { failed: string; pending: string }

/** A pull request's checks split the way the ci-loop step waits on them, or null when there are none. */
export function checkStates(checks: readonly Check[]): CheckStates | null {
  if (!checks.length) return null
  return {
    failed: checks.filter((check) => !isGreen(check) && !isPending(check)).map(line).join('\n'),
    pending: checks.filter(isPending).map(line).join('\n'),
  }
}
