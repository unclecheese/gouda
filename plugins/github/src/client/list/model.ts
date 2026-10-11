import type { Tone } from '@gouda/ui/kit.tsx'
import type { ListedPull, PullListFilter, PullListState } from '../../contract.ts'

export const STATES: Array<{ id: PullListState; label: string }> = [
  { id: 'open', label: 'Open' },
  { id: 'closed', label: 'Closed' },
  { id: 'merged', label: 'Merged' },
]

export const FILTERS: Array<{ value: PullListFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'mine', label: 'Mine' },
  { value: 'review', label: 'Review requested' },
  { value: 'mentioned', label: 'Mentioned' },
]

/** The filters GitHub's search answers, which are read on opening and focus only, never on every change. */
export const SEARCHED = new Set<PullListFilter>(['review', 'mentioned'])

/** Whether a pull matches the search box: its number (with or without #), or its title, author or branch, ignoring case. */
export function matchesSearch(pull: ListedPull, text: string): boolean {
  const query = text.trim().toLowerCase()
  if (!query) return true
  if (/^#?\d+$/.test(query)) return String(pull.number) === query.replace('#', '')
  return [pull.title, pull.author ?? '', pull.headRef].some((field) => field.toLowerCase().includes(query))
}

const CHECKS: Record<string, { tone: Tone; title: string }> = {
  SUCCESS: { tone: 'ok', title: 'Checks passed' },
  FAILURE: { tone: 'danger', title: 'Checks failed' },
  ERROR: { tone: 'danger', title: 'Checks failed' },
  PENDING: { tone: 'warn', title: 'Checks running' },
  EXPECTED: { tone: 'warn', title: 'Checks running' },
}

/** The checks rollup as a dot, or null when the pull has no checks. */
export const checksDot = (checks: string | null) => (checks ? CHECKS[checks] ?? { tone: 'muted' as Tone, title: `Checks ${checks.toLowerCase()}` } : null)

const REVIEWS: Record<string, { tone: Tone; label: string }> = {
  APPROVED: { tone: 'ok', label: 'Approved' },
  CHANGES_REQUESTED: { tone: 'danger', label: 'Changes requested' },
  REVIEW_REQUIRED: { tone: 'warn', label: 'Review required' },
}

export const reviewBadge = (decision: string | null) => (decision ? REVIEWS[decision] ?? null : null)
