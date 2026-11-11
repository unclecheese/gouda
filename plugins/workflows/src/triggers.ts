// Shared by the service and the renderer, so a trigger reads the same in a file's problems and in the section.
import type { WorkflowTriggerOn } from './contract.ts'

/** What each trigger waits for, in the words the Workflows section shows. */
export const TRIGGER_LABEL: Record<WorkflowTriggerOn, string> = {
  'checks-failed': 'When checks fail on my PR',
  'pr-conflicted': 'When my PR has conflicts',
  'pr-opened': 'When my PR opens',
  'pr-merged': 'When my PR merges',
  'pr-closed': 'When my PR closes unmerged',
  'review-requested': 'When my review is requested',
  'review-opened': 'When I open a PR to review',
  'worktree-created': 'When a worktree is created',
  schedule: 'On a schedule',
}

export const TRIGGER_EVENTS = Object.keys(TRIGGER_LABEL) as WorkflowTriggerOn[]

/** The events about a pull request, whose triggers may filter by its author, whether it's a draft, and its labels. */
export const PULL_TRIGGER_EVENTS: ReadonlySet<WorkflowTriggerOn> = new Set(['pr-opened', 'pr-merged', 'pr-closed', 'review-requested', 'review-opened', 'checks-failed', 'pr-conflicted'])

export const PULL_FILTER_KEYS = ['authors', 'draft', 'labels'] as const

const PR_FIELDS = [
  { pointer: '/pr/number', label: 'The pull request’s number' },
  { pointer: '/pr/title', label: 'Its title' },
  { pointer: '/pr/url', label: 'Its URL' },
  { pointer: '/pr/base', label: 'The branch it merges into' },
  { pointer: '/pr/head', label: 'Its branch' },
  { pointer: '/pr/headSha', label: 'Its head commit' },
  { pointer: '/pr/author', label: 'Its author’s login' },
  { pointer: '/pr/draft', label: 'Whether it’s a draft' },
  { pointer: '/pr/labels', label: 'Its labels’ names' },
]

/** What each trigger's event holds that a trigger's inputs may read, by JSON pointer, in the words the editor shows. */
export const TRIGGER_EVENT_FIELDS: Record<WorkflowTriggerOn, { pointer: string; label: string }[]> = {
  'checks-failed': [...PR_FIELDS, { pointer: '/failing', label: 'The failing checks' }],
  'pr-conflicted': PR_FIELDS,
  'pr-opened': PR_FIELDS,
  'pr-merged': PR_FIELDS,
  'pr-closed': PR_FIELDS,
  'review-requested': PR_FIELDS,
  'review-opened': PR_FIELDS,
  'worktree-created': [
    { pointer: '/worktree/name', label: 'The worktree’s name' },
    { pointer: '/worktree/branch', label: 'Its branch' },
    { pointer: '/worktree/base', label: 'The branch it came from' },
  ],
  schedule: [
    { pointer: '/schedule/dueAt', label: 'The time it was due, as an ISO instant' },
    { pointer: '/schedule/catchUp', label: 'Whether it’s catching up on a time missed while Gouda was closed' },
  ],
}
