// How a run and its steps read: the word per status, its tone, and elapsed time. Shared by the list
// and the detail so the two can't disagree about what "running" looks like.
import type { Session, Usage } from '@gouda/protocol/domain.ts'
import type { Tone } from '@gouda/ui/kit.tsx'
import type { JsonValue, WorkflowBudget, WorkflowChildRun, WorkflowRun, WorkflowRunDetail, WorkflowRunStatus, WorkflowStep, WorkflowStepStatus } from '../contract.ts'
import { LIVE_RUN, RETRYABLE_STEP } from '../statuses.ts'

type Status = WorkflowRunStatus | WorkflowStepStatus

// One map for step and run statuses, because where the two vocabularies share a word they mean the same thing.
const STATUS_LABEL: Record<Status, string> = {
  pending: 'Not started', running: 'Running', 'waiting-gate': 'Needs you', 'waiting-children': 'Waiting on child runs', gated: 'Needs you',
  cancelling: 'Cancelling', done: 'Done', 'completed-with-failures': 'Finished with failures',
  failed: 'Failed', skipped: 'Skipped', 'safety-rail': 'Stopped at a limit', cancelled: 'Cancelled',
}

const STATUS_TONE: Record<Status, Tone> = {
  pending: 'muted', running: 'accent', 'waiting-gate': 'warn', 'waiting-children': 'accent', gated: 'warn', cancelling: 'warn', done: 'ok',
  'completed-with-failures': 'warn', failed: 'danger', skipped: 'muted', 'safety-rail': 'danger', cancelled: 'muted',
}

/** The word a person reads for a step or run status: "Needs you", not `waiting-gate`. */
export const statusLabel = (status: Status): string => STATUS_LABEL[status]
export const statusTone = (status: Status): Tone => STATUS_TONE[status]

export const isLiveRun = (run: Pick<WorkflowRun, 'status'>): boolean => LIVE_RUN.has(run.status)
/** A step that is working, or waiting on a person or a child run. */
export const isLiveStep = (step: Pick<WorkflowStep, 'status'>): boolean =>
  step.status === 'running' || step.status === 'waiting-gate' || step.status === 'waiting-children'
export const isRetryable = (step: Pick<WorkflowStep, 'status'>): boolean => RETRYABLE_STEP.has(step.status)
/** A step that never started: not reached yet, or on a branch not taken. */
export const neverRan = (step: Pick<WorkflowStep, 'status'>): boolean => step.status === 'pending' || step.status === 'skipped'

/** The runs a step started. */
export const stepChildren = (run: WorkflowRunDetail, stepId: string): WorkflowChildRun[] => run.children.filter((child) => child.stepId === stepId)

/** "2 of 5 done", or nothing before the first child starts. */
export const childProgress = (children: readonly WorkflowChildRun[]): string =>
  children.length ? `${children.filter((child) => child.status === 'done').length} of ${children.length} done` : ''

/** The session a step's turns ran in: the one it recorded, else, while its first turn runs, the newest started for it. */
export function stepSession(sessions: readonly Session[], runId: string, step: WorkflowStep): Session | undefined {
  if (step.sessionId) return sessions.find((session) => session.id === step.sessionId)
  return sessions.findLast((session) => session.origin?.kind === 'workflow' && session.origin.runId === runId && session.origin.stepId === step.stepId)
}

/** A step's status as it reads. A running step whose Claude turn waits on a person reads as needing them. */
export const shownStatus = (step: WorkflowStep, sessions: readonly Session[] | undefined): WorkflowStepStatus =>
  step.status === 'running' && sessions && stepSession(sessions, step.runId, step)?.state === 'needs_input' ? 'waiting-gate' : step.status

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
  if (neverRan(step)) return ''
  const end = isLiveStep(step) ? now : step.updatedAt
  return formatDuration(end - step.createdAt)
}

/** "980", "12k", "1.3M". */
function formatTokens(count: number): string {
  if (count < 1000) return String(count)
  if (count < 999_500) return `${Math.round(count / 1000)}k`
  return `${Number((count / 1_000_000).toFixed(1))}M`
}

/** "$0.42 · 3 turns · 12k in, 3k out", with "of" each limit the budget sets, or nothing for work that never asked Claude. */
export function formatUsage(usage: Usage, budget: WorkflowBudget = {}): string {
  if (!usage.turns) return ''
  const of = (amount: string, limit: number | undefined, read: (limit: number) => string) => (limit == null ? amount : `${amount} of ${read(limit)}`)
  const dollars = (amount: number) => `$${amount.toFixed(2)}`
  const turns = budget.maxTurns ?? usage.turns
  return [
    of(dollars(usage.costUsd), budget.maxCostUsd, dollars),
    `${of(String(usage.turns), budget.maxTurns, String)} ${turns === 1 ? 'turn' : 'turns'}`,
    `${of(formatTokens(usage.inputTokens), budget.maxInputTokens, formatTokens)} in, ${of(formatTokens(usage.outputTokens), budget.maxOutputTokens, formatTokens)} out`,
  ].join(' · ')
}

/** The usage line with the cache reads it leaves out, for its tooltip. */
export const usageDetail = (usage: Usage, budget?: WorkflowBudget): string => `${formatUsage(usage, budget)} · ${formatTokens(usage.cacheReadTokens)} cache reads`

/** "now", "5m ago", "3h ago", "2d ago". */
export function ago(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`
}

/** A named output as it reads: text as it is, anything else as indented JSON. */
export const outputText = (value: JsonValue): string => (typeof value === 'string' ? value : JSON.stringify(value, null, 2))
