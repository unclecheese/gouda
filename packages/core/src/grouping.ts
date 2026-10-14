import type { PullRequest, ReviewGroup, SidebarGroup, Worktree } from '@gouda/protocol/domain.ts'

export const GROUP_ORDER: SidebarGroup[] = ['in_progress', 'awaiting_feedback', 'merged', 'archived']

export const GROUP_TITLE: Record<SidebarGroup, string> = {
  in_progress: 'In progress',
  awaiting_feedback: 'Awaiting feedback',
  merged: 'Merged',
  archived: 'Archived',
}

export function groupOf(worktree: Pick<Worktree, 'archivedAt'>, pr: PullRequest | null | undefined): SidebarGroup {
  if (worktree.archivedAt != null) return 'archived'
  if (pr?.state === 'merged') return 'merged'
  if (pr?.state === 'open') return 'awaiting_feedback'
  return 'in_progress'
}

export const REVIEW_GROUP_ORDER: ReviewGroup[] = ['reviewing', 'in_revision', 'approved', 'merged']

export const REVIEW_GROUP_TITLE: Record<ReviewGroup, string> = {
  reviewing: 'Reviewing',
  in_revision: 'In revision',
  approved: 'Approved',
  merged: 'Merged',
}

/** Whether a worktree is for reviewing someone else's pull request rather than the user's own work. The project folder never is. */
export const isReview = (worktree: Pick<Worktree, 'isPrimary'>, pr: PullRequest | null | undefined): pr is PullRequest =>
  !worktree.isPrimary && pr != null && !pr.mine

/** A closed pull request is done with, as a merged one is. */
export function reviewGroupOf(pr: PullRequest): ReviewGroup {
  if (pr.state === 'merged' || pr.state === 'closed') return 'merged'
  return pr.review ?? 'reviewing'
}
