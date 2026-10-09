// Shared by the service and the renderer, so a trigger reads the same in a file's problems and in the section.
import type { WorkflowTriggerOn } from './contract.ts'

/** What each trigger waits for, in the words the Workflows section shows. */
export const TRIGGER_LABEL: Record<WorkflowTriggerOn, string> = {
  'checks-failed': 'When checks fail',
  'pr-opened': 'When a PR opens',
  'worktree-created': 'When a worktree is created',
  schedule: 'On a schedule',
}

export const TRIGGER_EVENTS = Object.keys(TRIGGER_LABEL) as WorkflowTriggerOn[]

const PR_FIELDS = [
  { pointer: '/pr/number', label: 'The pull request’s number' },
  { pointer: '/pr/title', label: 'Its title' },
  { pointer: '/pr/url', label: 'Its URL' },
  { pointer: '/pr/base', label: 'The branch it merges into' },
  { pointer: '/pr/head', label: 'Its branch' },
  { pointer: '/pr/headSha', label: 'Its head commit' },
]

/** What each trigger's event holds that a trigger's inputs may read, by JSON pointer, in the words the editor shows. */
export const TRIGGER_EVENT_FIELDS: Record<WorkflowTriggerOn, { pointer: string; label: string }[]> = {
  'checks-failed': [...PR_FIELDS, { pointer: '/failing', label: 'The failing checks' }],
  'pr-opened': PR_FIELDS,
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
