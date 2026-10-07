// How a run and its steps read: the word per status, its tone, and elapsed time. Shared by the list
// and the detail so the two can't disagree about what "running" looks like.
import type { Tone } from '@gouda/ui/kit.tsx'
import type { WorkflowRun, WorkflowStep } from '../contract.ts'
import { BUILTIN_STEP_DESCRIPTIONS } from '../step-fields.ts'

// One map for step and run statuses, because where the two vocabularies share a word they mean the same thing.
const STATUS_LABEL: Record<string, string> = {
  pending: 'Not started', running: 'Running', 'waiting-gate': 'Needs you', gated: 'Needs you',
  waiting: 'Waiting', cancelling: 'Cancelling', done: 'Done', 'completed-with-failures': 'Finished with failures',
  failed: 'Failed', skipped: 'Skipped', 'safety-rail': 'Stopped at a limit', cancelled: 'Cancelled',
}

const STATUS_TONE: Record<string, Tone> = {
  running: 'accent', 'waiting-gate': 'warn', gated: 'warn', cancelling: 'warn', done: 'ok',
  'completed-with-failures': 'warn', failed: 'danger', 'safety-rail': 'danger',
}

const LIVE_RUN = new Set(['running', 'gated', 'cancelling'])

/** The word a person reads for a step or run status: "Needs you", not `waiting-gate`. */
export const statusLabel = (status: string | undefined): string => STATUS_LABEL[status ?? 'pending'] ?? status ?? 'Not started'
export const statusTone = (status: string | undefined): Tone => STATUS_TONE[status ?? 'pending'] ?? 'muted'
export const isLiveRun = (run: Pick<WorkflowRun, 'status'>): boolean => LIVE_RUN.has(run.status)

export const kindLabel = (kind: string): string => BUILTIN_STEP_DESCRIPTIONS[kind]?.label ?? kind

/** "48s", "1m12s", "2h04m". Short enough for a list column and exact enough to compare two steps. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

/** How long a run has taken. A live one counts up to `now`; a finished one never moves again. */
export const runElapsed = (run: WorkflowRun, now: number): string => formatDuration((isLiveRun(run) ? now : run.updatedAt) - run.createdAt)

/** How long a step has taken, or nothing for one that never started. */
export function stepElapsed(step: WorkflowStep, now: number): string {
  if (step.status === 'pending' || step.status === 'skipped') return ''
  const end = step.status === 'running' || step.status === 'waiting-gate' ? now : step.updatedAt
  return formatDuration(end - step.createdAt)
}

/** "now", "5m ago", "3h ago", "2d ago". */
export function ago(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`
}
