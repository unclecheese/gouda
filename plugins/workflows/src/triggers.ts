// Shared by the service and the renderer, so a trigger reads the same in a file's problems and in the section.
import type { WorkflowTriggerOn } from './contract.ts'

/** What each trigger waits for, in the words the Workflows section shows. */
export const TRIGGER_LABEL: Record<WorkflowTriggerOn, string> = {
  'checks-failed': 'When checks fail',
  'pr-opened': 'When a PR opens',
  'worktree-created': 'When a worktree is created',
}

export const TRIGGER_EVENTS = Object.keys(TRIGGER_LABEL) as WorkflowTriggerOn[]
