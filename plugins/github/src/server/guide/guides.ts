import { NO_USAGE, type TurnRequest } from '@gouda/plugin-agents/contract/turns.ts'
import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import type { Usage } from '@gouda/protocol/domain.ts'
import { isSafeBranchName } from '@gouda/core/command/ref-safety.ts'
import type { Database } from '@gouda/server/db.ts'
import type { EventBus } from '@gouda/server/events.ts'
import type { Git } from '@gouda/server/git.ts'
import { badRequest, conflict, HttpError } from '@gouda/server/http.ts'
import { GUIDE_CHANGED, GUIDE_FOCUS_MAX_CHARS, NO_PROGRESS, progressKeys, type DiffItem, type Guide, type GuideChanged, type GuideProgress, type GuideStatus, type GuideView, type ProgressMark, type StoredGuide } from '../../guide/model.ts'
import { checkCoverage, checkNotes } from './checks.ts'
import { parseDiff } from './diff.ts'
import { GUIDE_SCHEMA, guideTurn, type GuideAnswer } from './prompt.ts'

/** The worktree's pull request as the guide needs it: the branch it merges into, where that lives, and its head as GitHub last said. */
export type GuidePull = { number: number; baseRef: string; remote: string; headSha: string | null }

export type GuideTurns = Pick<AgentsPlugin, 'executeTurn' | 'closeSession'>

export type GuideDeps = {
  db: Database
  git: Pick<Git, 'run' | 'tryRun' | 'fetchBranch'>
  events: EventBus
  /** The worktree's checkout. Throws for one Gouda doesn't know. */
  pathOf(worktreeId: string): string
  /** The worktree's pull request: as last read, or read again when `fresh`. */
  pullOf(worktreeId: string, fresh: boolean): Promise<GuidePull | null>
  /** Asked when it's needed, since the agents plugin is made after this one. */
  turns(): GuideTurns | null
  now?(): number
}

type Change = { baseRef: string; baseSha: string; headSha: string; items: DiffItem[] }

/** What a guide is asked to cover beyond the change itself, and how its turn runs for a caller other than the Guide tab. */
export type GuideRequest = {
  /** What the person asked the guide to focus on. */
  focus?: string
  /** Why the change exists, such as a workflow's plan or an earlier step's report. */
  background?: string
  /** Keeps a guide already written for the same commits rather than writing it again. */
  reuse?: boolean
  /** The turn's session and what it hears, for a workflow step. Its session is then left for its run to close. */
  turn?: Partial<Pick<TurnRequest, 'origin' | 'title' | 'onEvent' | 'onLateUsage'>>
}

/** How writing a guide ended. A guide kept as it was spent nothing. */
export type GuideOutcome = { status: 'ready' | 'failed' | 'stopped'; guide: Guide | null; error: string | null; sessionId: string | null; usage: Usage }

/** A guide being written, or kept: whether this call started its turn, and how it ends. */
export type GuideRun = { started: boolean; finished: Promise<GuideOutcome> }

const failedOutcome = (error: unknown): GuideOutcome => ({ status: 'failed', guide: null, error: error instanceof Error ? error.message : String(error), sessionId: null, usage: NO_USAGE })

type Row = {
  worktree_id: string
  pull_number: number
  base_ref: string
  base_sha: string
  head_sha: string
  status: GuideStatus
  guide: string | null
  error: string | null
  session_id: string | null
  progress: string | null
  cost_usd: number | null
  created_at: number
  updated_at: number
}

const RESTARTED = 'Gouda restarted while Claude was writing this guide.'
const STOPPED = 'Stopped before the guide was ready.'
const DIFF_FLAGS = ['-c', 'diff.suppressBlankEmpty=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U3', '--src-prefix=a/', '--dst-prefix=b/', '--no-relative', '-M']

const stored = (row: Row): StoredGuide => ({
  status: row.status,
  pullNumber: row.pull_number,
  baseRef: row.base_ref,
  baseSha: row.base_sha,
  headSha: row.head_sha,
  sessionId: row.session_id,
  error: row.error,
  guide: row.guide ? (JSON.parse(row.guide) as Guide) : null,
  progress: row.progress ? (JSON.parse(row.progress) as GuideProgress) : NO_PROGRESS,
  costUsd: row.cost_usd,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

/**
 * Each worktree's review guide: one Claude turn, read-only, that arranges the pull request's hunks as a path through the
 * change, checked so it shows every hunk once and holds every note to the line it quotes. A worktree keeps one guide, and
 * writes one at a time. A new commit makes it stale but doesn't write it again.
 */
export class Guides {
  readonly #deps: GuideDeps
  readonly #running = new Map<string, { controller: AbortController; finished: Promise<GuideOutcome> }>()

  constructor(deps: GuideDeps) {
    this.#deps = deps
    this.#db.run(`UPDATE review_guides SET status = 'failed', error = ? WHERE status = 'generating'`, RESTARTED)
  }

  get #db() {
    return this.#deps.db
  }

  #now() {
    return this.#deps.now?.() ?? Date.now()
  }

  #row(worktreeId: string): Row | null {
    return this.#db.get<Row>('SELECT * FROM review_guides WHERE worktree_id = ?', worktreeId) ?? null
  }

  #changed(worktreeId: string) {
    this.#deps.events.publish(GUIDE_CHANGED, { worktreeId } satisfies GuideChanged)
  }

  async view(worktreeId: string): Promise<GuideView> {
    const path = this.#deps.pathOf(worktreeId)
    const pull = await this.#deps.pullOf(worktreeId, false)
    const row = this.#row(worktreeId)
    const guide = row ? stored(row) : null
    const head = guide ? await this.#deps.git.tryRun(path, ['rev-parse', 'HEAD']) : null
    return {
      pull: pull && { number: pull.number, headSha: pull.headSha },
      guide,
      stale: !!guide && !!head && guide.headSha !== head,
      matchesPull: guide?.status === 'ready' && pull?.headSha === guide.headSha,
    }
  }

  /** Starts writing the worktree's guide, or joins the one being written, and answers the view. */
  async generate(worktreeId: string, options: { focus?: string } = {}): Promise<GuideView> {
    await this.start(worktreeId, options)
    return this.view(worktreeId)
  }

  /**
   * Starts writing the worktree's guide, or joins the one being written. With `reuse`, a guide already written for the
   * same commits is kept rather than written again. `started` says whether this call began a turn of its own.
   */
  async start(worktreeId: string, options: GuideRequest = {}): Promise<GuideRun> {
    const focus = options.focus?.trim() || undefined
    if (focus && focus.length > GUIDE_FOCUS_MAX_CHARS) throw badRequest('focus_too_long', `Keep what the guide should focus on to ${GUIDE_FOCUS_MAX_CHARS} characters.`)
    const joined = this.#running.get(worktreeId)
    if (joined) return { started: false, finished: joined.finished }
    const path = this.#deps.pathOf(worktreeId)
    const turns = this.#deps.turns()
    if (!turns) throw new HttpError(503, 'agents_unavailable', 'Claude isn’t available to write the guide.')
    const controller = new AbortController()
    let settle!: (outcome: GuideOutcome) => void
    const finished = new Promise<GuideOutcome>((resolve) => (settle = resolve))
    // Held before the first await, so a second request joins this one.
    this.#running.set(worktreeId, { controller, finished })
    const end = (outcome: GuideOutcome) => {
      this.#running.delete(worktreeId)
      settle(outcome)
    }
    let pull: GuidePull
    let change: Change
    try {
      const found = await this.#deps.pullOf(worktreeId, true)
      if (!found) throw conflict('no_pull', 'This worktree has no pull request to guide.')
      pull = found
      change = await this.#readChange(path, pull)
    } catch (error) {
      end(failedOutcome(error))
      throw error
    }
    const before = this.#row(worktreeId)
    const sameCommits = before?.base_sha === change.baseSha && before.head_sha === change.headSha
    if (options.reuse && sameCommits && before.status === 'ready' && before.guide) {
      end({ status: 'ready', guide: JSON.parse(before.guide) as Guide, error: null, sessionId: before.session_id, usage: NO_USAGE })
      return { started: false, finished }
    }
    const sessionId = sameCommits && before.status === 'failed' ? before.session_id : null
    const createdAt = this.#now()
    this.#db.run(
      `INSERT INTO review_guides (worktree_id, pull_number, base_ref, base_sha, head_sha, status, guide, error, session_id, progress, cost_usd, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'generating', NULL, NULL, ?, NULL, NULL, ?, ?)
       ON CONFLICT (worktree_id) DO UPDATE SET pull_number = excluded.pull_number, base_ref = excluded.base_ref, base_sha = excluded.base_sha,
         head_sha = excluded.head_sha, status = 'generating', guide = NULL, error = NULL, session_id = excluded.session_id, progress = NULL,
         cost_usd = NULL, created_at = excluded.created_at, updated_at = excluded.updated_at`,
      worktreeId, pull.number, change.baseRef, change.baseSha, change.headSha, sessionId, createdAt, createdAt,
    )
    this.#changed(worktreeId)
    void this.#write(worktreeId, createdAt, change, { ...options, focus, sessionId, signal: controller.signal, turns, pull: pull.number }).then(end)
    return { started: true, finished }
  }

  async #write(
    worktreeId: string,
    createdAt: number,
    change: Change,
    request: GuideRequest & { sessionId: string | null; signal: AbortSignal; turns: GuideTurns; pull: number },
  ): Promise<GuideOutcome> {
    const save = (fields: Partial<Pick<Row, 'status' | 'guide' | 'error' | 'session_id' | 'cost_usd'>>) => {
      const entries = Object.entries(fields)
      this.#db.run(
        `UPDATE review_guides SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE worktree_id = ? AND created_at = ?`,
        ...entries.map(([, value]) => value ?? null), this.#now(), worktreeId, createdAt,
      )
      this.#changed(worktreeId)
    }
    let sessionKnown = request.sessionId != null
    try {
      const { prompt, context } = guideTurn(change, { focus: request.focus, background: request.background })
      const turn = await request.turns.executeTurn({
        worktreeId,
        prompt,
        context,
        schema: GUIDE_SCHEMA,
        readOnly: true,
        title: `Review guide · #${request.pull}`,
        origin: { kind: 'guide' },
        ...request.turn,
        signal: request.signal,
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
        onEvent: (record) => {
          request.turn?.onEvent?.(record)
          if (sessionKnown) return
          sessionKnown = true
          save({ session_id: record.sessionId })
        },
      })
      const cost = turn.usage.costUsd
      const sessionId = turn.sessionId || null
      if (turn.status !== 'ok') {
        const error = turn.status === 'cancelled' ? STOPPED : turn.error ?? `Claude's turn ended ${turn.status}.`
        save({ status: 'failed', error, session_id: sessionId, cost_usd: cost })
        return { status: turn.status === 'cancelled' ? 'stopped' : 'failed', guide: null, error, sessionId, usage: turn.usage }
      }
      const guide = checkNotes(checkCoverage(turn.structured as GuideAnswer, change.items))
      save({ status: 'ready', guide: JSON.stringify(guide), session_id: sessionId, cost_usd: cost })
      // A workflow step's session is its run's to close.
      if (!request.turn?.origin) await request.turns.closeSession(turn.sessionId).catch(() => undefined)
      return { status: 'ready', guide, error: null, sessionId, usage: turn.usage }
    } catch (error) {
      const outcome = failedOutcome(error)
      save({ status: 'failed', error: outcome.error })
      return outcome
    }
  }

  /** The change the worktree's HEAD makes against where it leaves the pull request's base, fetched first when it can be. */
  async #readChange(path: string, pull: GuidePull): Promise<Change> {
    if (!isSafeBranchName(pull.baseRef)) throw conflict('bad_base', `"${pull.baseRef}" isn't a branch name Gouda can fetch.`)
    // Offline, the last fetched copy of the base still does.
    await this.#deps.git.fetchBranch(path, pull.baseRef, pull.remote).catch(() => undefined)
    let baseSha: string | null = null
    for (const ref of [`refs/remotes/${pull.remote}/${pull.baseRef}`, `refs/heads/${pull.baseRef}`]) {
      baseSha = await this.#deps.git.tryRun(path, ['merge-base', ref, 'HEAD'])
      if (baseSha) break
    }
    if (!baseSha) throw conflict('no_base', `Couldn't find where this branch leaves ${pull.baseRef}.`)
    const headSha = await this.#deps.git.tryRun(path, ['rev-parse', 'HEAD'])
    if (!headSha) throw conflict('no_head', "Couldn't read the worktree's HEAD.")
    let diff: string
    try {
      diff = await this.#deps.git.run(path, [...DIFF_FLAGS, baseSha, headSha], { timeoutMs: 120_000 })
    } catch {
      throw conflict('diff_failed', "Couldn't read the diff. It may be too large for a guide.")
    }
    const items = parseDiff(diff)
    if (!items.length) throw conflict('empty_diff', `This branch changes nothing against ${pull.baseRef}.`)
    return { baseRef: pull.baseRef, baseSha, headSha, items }
  }

  /** Stops the guide being written, which then reads as failed. */
  stop(worktreeId: string): void {
    this.#running.get(worktreeId)?.controller.abort()
  }

  /** Marks a page reviewed or a note checked, or undoes it. */
  async mark(worktreeId: string, mark: ProgressMark): Promise<GuideView> {
    this.#deps.pathOf(worktreeId)
    const row = this.#row(worktreeId)
    const guide = row?.status === 'ready' && row.guide ? (JSON.parse(row.guide) as Guide) : null
    if (!row || !guide) throw conflict('no_guide', 'This worktree has no guide ready.')
    const keys = progressKeys(guide)
    const progress = row.progress ? (JSON.parse(row.progress) as GuideProgress) : NO_PROGRESS
    const [list, key] = 'page' in mark ? (['pages', mark.page] as const) : (['notes', mark.note] as const)
    if (!(list === 'pages' ? keys.pages : keys.notes).has(key)) throw badRequest('unknown_mark', `The guide has no ${list === 'pages' ? 'page' : 'note'} ${key}.`)
    const rest = progress[list].filter((existing) => existing !== key)
    const next = { ...progress, [list]: mark.done ? [...rest, key] : rest }
    this.#db.run('UPDATE review_guides SET progress = ? WHERE worktree_id = ?', JSON.stringify(next), worktreeId)
    this.#changed(worktreeId)
    return this.view(worktreeId)
  }

  /** Stops and forgets the worktree's guide, as its worktree goes. */
  async forget(worktreeId: string): Promise<void> {
    const running = this.#running.get(worktreeId)
    running?.controller.abort()
    await running?.finished
    this.#db.run('DELETE FROM review_guides WHERE worktree_id = ?', worktreeId)
  }

  /** Stops every guide being written and waits for each to end. */
  async close(): Promise<void> {
    const running = [...this.#running.values()]
    running.forEach(({ controller }) => controller.abort())
    await Promise.all(running.map(({ finished }) => finished))
  }
}
