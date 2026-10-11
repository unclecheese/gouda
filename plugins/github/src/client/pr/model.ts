import type { Check, Comment, PendingComment, PullCommit, PullDetail, Review, Thread } from '../../contract.ts'

// The pull request tool's rules: the review decision, the checks rollup, and the
// sentences action failures read as.

export type ReviewDecision = { state: 'changes-requested' | 'approved' | 'none'; reviewers: string[] }

/**
 * Where the reviews stand, the way GitHub decides it: each author's latest approval, change request
 * or dismissal counts, and a plain comment changes nothing. One change request outweighs any number
 * of approvals. `reviewers` names whoever holds the winning state.
 */
export function reviewDecision(reviews: readonly Review[]): ReviewDecision {
  const latest = new Map<string, string>()
  for (const review of [...reviews].sort((a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0))) {
    const state = (review.state ?? '').toUpperCase()
    if (!review.author || (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED' && state !== 'DISMISSED')) continue
    latest.set(review.author, state)
  }
  const holding = (wanted: string) => [...latest].filter(([, state]) => state === wanted).map(([author]) => author)
  const blocking = holding('CHANGES_REQUESTED')
  if (blocking.length) return { state: 'changes-requested', reviewers: blocking }
  const approving = holding('APPROVED')
  return approving.length ? { state: 'approved', reviewers: approving } : { state: 'none', reviewers: [] }
}

export const FAILED_STATUSES = new Set(['failure', 'error', 'startup_failure', 'cancelled', 'timed_out'])
const IN_PROGRESS_STATUSES = new Set(['pending', 'in_progress', 'queued', 'requested', 'waiting', 'expected'])

export type ChecksState = 'success' | 'failure' | 'pending' | 'mixed'

/** One dot for all the checks: red if any failed, amber if any still running, split if both, else green. */
export function checksState(checks: readonly Pick<Check, 'status'>[]): ChecksState {
  let failed = false
  let pending = false
  for (const c of checks) {
    const s = (c.status ?? '').toLowerCase()
    if (FAILED_STATUSES.has(s)) failed = true
    else if (IN_PROGRESS_STATUSES.has(s)) pending = true
  }
  if (failed && pending) return 'mixed'
  if (failed) return 'failure'
  if (pending) return 'pending'
  return 'success'
}

export type Tone = 'ok' | 'warn' | 'danger' | 'muted'

const CHECKS_TONE: Record<ChecksState, Tone> = { success: 'ok', failure: 'danger', pending: 'warn', mixed: 'danger' }

/** The rollup dot: its tone, and whether it's split red and amber. */
export function checksDot(checks: readonly Pick<Check, 'status'>[]): { tone: Tone; mixed: boolean } {
  const state = checksState(checks)
  return { tone: CHECKS_TONE[state], mixed: state === 'mixed' }
}

/** The tone of one check's dot in the Checks section. */
export function checkStatusTone(status: string | null): Tone {
  const s = (status ?? '').toLowerCase()
  if (FAILED_STATUSES.has(s)) return 'danger'
  if (IN_PROGRESS_STATUSES.has(s)) return 'warn'
  return s === 'success' ? 'ok' : 'muted'
}

const CHECK_WORDS: Record<string, string> = {
  success: 'Passed',
  failure: 'Failed',
  error: 'Failed',
  startup_failure: 'Failed',
  cancelled: 'Cancelled',
  timed_out: 'Timed out',
  skipped: 'Skipped',
  neutral: 'Neutral',
  stale: 'Stale',
  action_required: 'Needs action',
  in_progress: 'Running',
  queued: 'Queued',
  requested: 'Queued',
  pending: 'Waiting',
  waiting: 'Waiting',
  expected: 'Waiting',
  completed: 'Finished',
}

/** A check's status as a word. A check with no status hasn't started. */
export function checkStatusWord(status: string | null | undefined): string {
  const key = (status ?? '').toLowerCase()
  if (!key) return 'Waiting'
  const word = CHECK_WORDS[key]
  if (word) return word
  const spaced = key.replaceAll('_', ' ')
  return spaced[0]!.toUpperCase() + spaced.slice(1)
}

/** Every check in one phrase: what's failing, else what needs a person, else what's running, else passed. */
export function checksSummary(checks: readonly Pick<Check, 'status'>[]): string {
  if (!checks.length) return 'No checks'
  let failing = 0
  let needsAction = 0
  let running = 0
  for (const check of checks) {
    const status = (check.status ?? '').toLowerCase()
    if (FAILED_STATUSES.has(status)) failing += 1
    else if (status === 'action_required') needsAction += 1
    else if (!status || IN_PROGRESS_STATUSES.has(status)) running += 1
  }
  const counted = (count: number) => `${count} check${count === 1 ? '' : 's'}`
  if (failing) return `${counted(failing)} failing`
  if (needsAction) return `${counted(needsAction)} ${needsAction === 1 ? 'needs' : 'need'} action`
  if (running) return `${counted(running)} running`
  return 'All checks passed'
}

/** Where a pending comment will land: the file's name and its line, or its span of lines. */
export function pendingPlace(comment: PendingComment): string {
  const name = comment.path.split('/').pop() || comment.path
  return comment.startLine != null ? `${name}, lines ${comment.startLine}–${comment.line}` : `${name}, line ${comment.line}`
}

export const avatarUrl = (login: string, size = 40) => `https://github.com/${encodeURIComponent(login)}.png?size=${size}`

const SENTENCES: Record<string, string> = {
  head_moved: 'New commits arrived since you looked. Review them, then merge.',
  not_mergeable: "GitHub won't merge this pull request yet. Check its reviews and checks.",
  update_refused: "GitHub couldn't update this branch.",
  pull_not_merged: 'Gouda only deletes the branch once the pull request has merged.',
  fork_branch: "Gouda doesn't delete branches in forks.",
  default_branch: "That's the repository's default branch, so Gouda won't delete it.",
  reauth: "GitHub turned down Gouda's sign-in. Reconnect GitHub.",
  auto_merge_not_allowed: "This repository doesn't allow auto-merge.",
  node_id_unknown: "Gouda hasn't finished loading this pull request. Refresh it and try again.",
  head_sha_unknown: "Gouda hasn't finished loading this pull request. Refresh it and try again.",
  rate_limited: 'GitHub is limiting requests. Try again in a minute.',
  forbidden: "Your GitHub account can't do that on this repository.",
  sso: "GitHub needs you to authorise this token for your organisation's single sign-on.",
  github_unavailable: "GitHub didn't answer. Try again.",
}

export type MergeReason = { tone: 'warn' | 'danger' | 'neutral'; text: string }

/** What GitHub's merge state means for merging now, or null when nothing stands in the way. */
export function mergeReason(status: string | null, base: string | null): MergeReason | null {
  switch (status) {
    case 'BLOCKED':
      return { tone: 'warn', text: "Required reviews or checks haven't passed." }
    case 'BEHIND':
      return { tone: 'warn', text: `This branch is behind ${base ?? 'its base'}. Update it before merging.` }
    case 'DIRTY':
      return { tone: 'danger', text: 'This branch has conflicts to resolve before it can merge.' }
    case 'DRAFT':
      return { tone: 'neutral', text: "Drafts can't merge. Mark it ready for review first." }
    case 'UNSTABLE':
      return { tone: 'warn', text: "Some checks are failing, but they aren't required. It can still merge." }
    case 'UNKNOWN':
      return { tone: 'neutral', text: 'GitHub is still working out whether this can merge.' }
    default:
      return null
  }
}

/** Merge states GitHub will merge from. A pull read before GitHub reported one is let through, and GitHub decides. */
export const canMerge = (status: string | null) => status == null || status === 'CLEAN' || status === 'UNSTABLE' || status === 'HAS_HOOKS'

export type ActionFailure = { text: string; code?: string }

const isBare = (text: string, code: string | undefined) => !text || text === code || /^\d{3}$/.test(text)

/** A failed action as a sentence, and its code. GitHub's own prose is kept; a bare code or status is replaced. */
export function actionFailure(cause: unknown): ActionFailure {
  const text = cause instanceof Error ? cause.message : String((cause as { message?: unknown })?.message ?? cause)
  const raw = (cause as { code?: unknown } | null)?.code
  const code = typeof raw === 'string' ? raw : undefined
  const sentence = isBare(text, code) ? (code && SENTENCES[code]) || "GitHub didn't accept that. Try again." : text
  return { text: sentence, ...(code ? { code } : {}) }
}

export function hasRenderableBody(body: string | null | undefined): boolean {
  if (!body) return false
  if (/<(img|pre|code|table|ul|ol|blockquote)\b/i.test(body)) return true
  return body.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim().length > 0
}

export function reviewAction(state: string | null): string {
  switch ((state ?? '').toUpperCase()) {
    case 'APPROVED':
      return 'approved'
    case 'CHANGES_REQUESTED':
      return 'requested changes'
    case 'COMMENTED':
      return 'reviewed'
    case 'DISMISSED':
      return 'dismissed review'
    default:
      return state ? state.toLowerCase().replaceAll('_', ' ') : 'reviewed'
  }
}

export const shouldShowReviewSummary = (review: Review) =>
  hasRenderableBody(review.body) || (review.state ?? '').toUpperCase() !== 'COMMENTED'

const byTime = <T extends { createdAt: number | null }>(a: T, b: T) =>
  (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER)

export const threadComments = (thread: Thread) => [...thread.comments].sort(byTime)
const threadCreatedAt = (thread: Thread) => threadComments(thread)[0]?.createdAt ?? null

export type ConversationEntry =
  | { kind: 'review'; id: string; key: string; createdAt: number | null; review: Review }
  | { kind: 'comment'; id: string; key: string; createdAt: number | null; comment: Comment }
  | { kind: 'commit'; id: string; key: string; createdAt: number | null; commit: PullCommit }
  | { kind: 'thread'; id: string; key: string; createdAt: number | null; thread: Thread }

type Unkeyed<T> = T extends unknown ? Omit<T, 'key'> : never

/**
 * Every turn of a pull request's conversation, oldest first, keyed `kind:id` so an entry keeps its
 * element across refetches. An id seen twice in one kind gets a numbered key rather than a duplicate.
 */
export function conversationEntries(data: PullDetail | null | undefined): ConversationEntry[] {
  if (!data) return []
  const entries: Unkeyed<ConversationEntry>[] = [
    ...data.reviews.filter(shouldShowReviewSummary).map((review) => ({ kind: 'review' as const, id: review.id, createdAt: review.submittedAt, review })),
    ...data.comments.map((comment) => ({ kind: 'comment' as const, id: comment.id, createdAt: comment.createdAt, comment })),
    ...data.commits.map((commit) => ({ kind: 'commit' as const, id: commit.sha, createdAt: commit.committedAt, commit })),
    ...data.threads.filter((thread) => thread.comments.length > 0).map((thread) => ({ kind: 'thread' as const, id: thread.threadId, createdAt: threadCreatedAt(thread), thread })),
  ]
  const seen = new Map<string, number>()
  const keyed = entries.map((entry) => {
    const base = `${entry.kind}:${entry.id}`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return { ...entry, key: count === 1 ? base : `${base}#${count}` } as ConversationEntry
  })
  return keyed.sort(byTime)
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s/

export function stripTimestamps(text: string): string {
  return text.replace(/\r\n/g, '\n').split('\n').map((line) => line.replace(TIMESTAMP, '')).join('\n')
}

/**
 * A job's log cut into one slice per step. GitHub logs are one blob per job, each line timestamped,
 * with every step a top-level `##[group]` section in order; when the sections and steps don't line
 * up one to one, no step gets a slice and the whole log stands in.
 */
export function splitJobLog(text: string, steps: Array<{ number: number }>): { byStep: Map<number, string>; full: string } {
  const full = stripTimestamps(text)
  const byStep = new Map<number, string>()
  const sections: string[] = []
  let current: string[] | null = null
  for (const line of full.split('\n')) {
    if (line.startsWith('##[group]')) {
      if (current) sections.push(current.join('\n'))
      current = [line]
    } else if (current) {
      current.push(line)
    }
  }
  if (current) sections.push(current.join('\n'))
  if (sections.length === steps.length) steps.forEach((s, i) => byStep.set(s.number, sections[i]!))
  return { byStep, full }
}
