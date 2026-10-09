import type { WorkflowLayer } from '../contract.ts'

/** How each layer reads in the UI: its short label, what it means, and the action that copies a file into it. */
export const LAYER: Record<WorkflowLayer, { label: string; title: string; duplicateTo: string }> = {
  repo: { label: 'repo', title: 'Saved in the repository', duplicateTo: 'Duplicate to repo' },
  user: { label: 'personal', title: 'Saved on this computer', duplicateTo: 'Duplicate to my workflows' },
}
