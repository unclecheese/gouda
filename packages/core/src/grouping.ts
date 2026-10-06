import type { PullRequest, SidebarGroup, Worktree } from '@gouda/protocol/domain.ts'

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
