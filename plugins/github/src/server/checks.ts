import type { Check } from '../contract.ts'

const GREEN = new Set(['success', 'neutral', 'skipped'])

/**
 * A pull request's checks as `checks-green` and the ci-loop step read them: '' when every check is
 * green, a line per check that isn't, or null when there are none. A pull request whose checks
 * haven't registered yet is not a green one.
 */
export function failingChecks(checks: readonly Check[]): string | null {
  if (!checks.length) return null
  return checks
    .filter((check) => !GREEN.has((check.status ?? '').toLowerCase()))
    .map((check) => `- ${check.name}: ${check.status ?? 'PENDING'}${check.url ? ` (${check.url})` : ''}`)
    .join('\n')
}
