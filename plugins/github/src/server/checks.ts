import type { Check, ChecksSettled } from '../contract.ts'

const GREEN = new Set(['success', 'neutral', 'skipped'])
// A check run that is queued or running, or a status context still waiting on its result.
const PENDING = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending', 'expected'])

const isGreen = (check: Check) => GREEN.has((check.status ?? '').toLowerCase())
const isPending = (check: Check) => check.status == null || PENDING.has(check.status.toLowerCase())
const isFailed = (check: Check) => !isGreen(check) && !isPending(check)
const line = (check: Check) => `- ${check.name}: ${check.status ?? 'PENDING'}${check.url ? ` (${check.url})` : ''}`

/**
 * A pull request's checks as a workflow step reads them: the commit they ran on, how many there are,
 * and a line per check that isn't green, all together and split into those that finished red and
 * those still running, and every check's name by how it stands. A pull request whose checks haven't
 * registered yet has none, which is not the same as green.
 */
export type CheckStates = {
  headSha: string | null
  count: number
  failing: string
  failed: string
  pending: string
  checks: { passed: string[]; failed: string[]; pending: string[] }
}

export function checkStates(checks: readonly Check[], headSha: string | null): CheckStates {
  const lines = (keep: (check: Check) => boolean) => checks.filter(keep).map(line).join('\n')
  const names = (keep: (check: Check) => boolean) => checks.filter(keep).map((check) => check.name)
  return {
    headSha,
    count: checks.length,
    failing: lines((check) => !isGreen(check)),
    failed: lines(isFailed),
    pending: lines(isPending),
    checks: { passed: names(isGreen), failed: names(isFailed), pending: names(isPending) },
  }
}

/** Whether checks have all finished, and those that failed. Null while any is still running, or before any has registered. */
export function settledChecks(checks: readonly Check[]): Pick<ChecksSettled, 'state' | 'failing'> | null {
  if (!checks.length || checks.some(isPending)) return null
  const failing = checks.filter((check) => !isGreen(check)).map(({ name, status, url }) => ({ name, status, url }))
  return { state: failing.length ? 'red' : 'green', failing }
}

/** `n` and `noun`, plural unless `n` is 1. */
export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** A pull request's checks as Claude reads them: those that finished red and those still running, called out ahead of those that passed. */
export function checksReport(number: number, checks: readonly Check[], headSha: string | null): string {
  if (!checks.length) return `Pull request #${number} has no checks yet. That isn't the same as green.`
  const failed = checks.filter(isFailed)
  const pending = checks.filter(isPending)
  const on = headSha ? ` on ${headSha.slice(0, 7)}` : ''
  const summary = failed.length || pending.length ? `: ${failed.length} failed, ${pending.length} pending.` : ', all green.'
  const groups = [['Failed', failed], ['Pending', pending], ['Passed', checks.filter(isGreen)]] as const
  return [
    `Pull request #${number} has ${count(checks.length, 'check')}${on}${summary}`,
    ...groups.filter(([, group]) => group.length).map(([title, group]) => `${title}:\n${group.map(line).join('\n')}`),
  ].join('\n\n')
}
