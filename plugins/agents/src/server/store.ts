import { randomUUID } from 'node:crypto'
import type { PermissionMode, RemoteControl, Session, SessionChoice, SessionOrigin, SessionState, Usage } from '@gouda/protocol/domain.ts'
import { openDatabase, type Database, type Row } from '@gouda/server/db.ts'
import type { AgentCommand, AgentEvent, AgentEventRecord, AgentToolCall } from '../contract/events.ts'
import { glanceTool, planProgress, type SessionGlance } from '../contract/glance.ts'
import type { PlanLimit } from '../contract/limits.ts'

// Readings of the same window can put its reset this far apart.
const RESET_DRIFT_MS = 60_000

const sameWindow = (a: PlanLimit | undefined, b: Pick<PlanLimit, 'resetsAt'>): a is PlanLimit =>
  a != null && (a.resetsAt === b.resetsAt || (a.resetsAt != null && b.resetsAt != null && Math.abs(a.resetsAt - b.resetsAt) < RESET_DRIFT_MS))

const MIGRATIONS = [
  `CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    worktree_id TEXT NOT NULL,
    title TEXT NOT NULL,
    harness TEXT NOT NULL,
    acp_session_id TEXT,
    state TEXT NOT NULL,
    sort INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX sessions_worktree ON sessions(worktree_id);
  CREATE TABLE events (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (session_id, seq)
  );`,
  `ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE plan_limits (window TEXT PRIMARY KEY, payload TEXT NOT NULL);`,
  `ALTER TABLE sessions ADD COLUMN commands TEXT;`,
  `CREATE TABLE context_selection (worktree_id TEXT PRIMARY KEY, selection TEXT NOT NULL);`,
  `ALTER TABLE sessions ADD COLUMN origin TEXT;`,
  `ALTER TABLE sessions ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN cost_seen REAL NOT NULL DEFAULT 0;`,
  `ALTER TABLE sessions ADD COLUMN context_used INTEGER;
  ALTER TABLE sessions ADD COLUMN context_size INTEGER;`,
  `CREATE TABLE images (id TEXT NOT NULL, worktree_id TEXT NOT NULL, mime_type TEXT NOT NULL, PRIMARY KEY (id, worktree_id));`,
  `ALTER TABLE images ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE sessions ADD COLUMN mode TEXT;
  ALTER TABLE sessions ADD COLUMN modes TEXT;`,
  `ALTER TABLE sessions ADD COLUMN model TEXT;
  ALTER TABLE sessions ADD COLUMN models TEXT;
  ALTER TABLE sessions ADD COLUMN effort TEXT;
  ALTER TABLE sessions ADD COLUMN efforts TEXT;`,
  `ALTER TABLE sessions ADD COLUMN title_generated INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE sessions ADD COLUMN fork_of TEXT;`,
  `ALTER TABLE sessions ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE sessions ADD COLUMN remote TEXT;`,
]

/**
 * How a session starts: fresh, picked up from a Claude Code session started elsewhere, or for a workflow step.
 * `mode` is the permission mode to run it in.
 */
export type NewSession = { acpSessionId?: string; title?: string; origin?: SessionOrigin; mode?: string }

/** The model and effort a session runs with, and the ones Claude offers. Null clears one; absent leaves it be. */
export type SessionConfig = { model?: string; models?: SessionChoice[]; effort?: string | null; efforts?: SessionChoice[] | null }

const toSession = (row: Row): Session => ({
  id: row.id as string,
  worktreeId: row.worktree_id as string,
  title: row.title as string,
  harness: 'claude',
  acpSessionId: (row.acp_session_id as string | null) ?? null,
  state: row.state as SessionState,
  order: row.sort as number,
  createdAt: row.created_at as number,
  closedAt: (row.closed_at as number | null) ?? null,
  ...(row.origin ? { origin: JSON.parse(row.origin as string) as SessionOrigin } : {}),
  ...(row.turns ? {
    usage: {
      inputTokens: row.input_tokens as number, cacheReadTokens: row.cache_read_tokens as number, outputTokens: row.output_tokens as number,
      costUsd: row.cost_usd as number, turns: row.turns as number,
    },
  } : {}),
  ...(row.context_size ? { contextWindow: { used: row.context_used as number, size: row.context_size as number } } : {}),
  ...(row.mode ? { mode: row.mode as string } : {}),
  ...(row.modes ? { modes: JSON.parse(row.modes as string) as PermissionMode[] } : {}),
  ...(row.model ? { model: row.model as string } : {}),
  ...(row.models ? { models: JSON.parse(row.models as string) as SessionChoice[] } : {}),
  ...(row.effort ? { effort: row.effort as string } : {}),
  ...(row.efforts ? { efforts: JSON.parse(row.efforts as string) as SessionChoice[] } : {}),
  ...(row.unread ? { unread: true } : {}),
  ...(row.remote ? { remote: JSON.parse(row.remote as string) as RemoteControl } : {}),
})

export class SessionStore {
  readonly db: Database

  constructor(dataDir: string) {
    this.db = openDatabase(dataDir, 'agents.sqlite', MIGRATIONS)
  }

  commands(sessionId: string): AgentCommand[] {
    const row = this.db.get<{ commands: string | null }>('SELECT commands FROM sessions WHERE id = ?', sessionId)
    return row?.commands ? JSON.parse(row.commands) : []
  }

  setCommands(sessionId: string, commands: AgentCommand[]): void {
    this.db.run('UPDATE sessions SET commands = ? WHERE id = ?', JSON.stringify(commands), sessionId)
  }

  limits(): PlanLimit[] {
    return this.db.all<{ payload: string }>('SELECT payload FROM plan_limits ORDER BY window').map((r) => JSON.parse(r.payload))
  }

  /**
   * Records a reading. While the window hasn't reset, one without a utilization keeps the last known figure, and one
   * without a status, as a read of Claude's plan usage is, keeps the status a turn last reported until it shows less used.
   */
  recordLimit(reading: Omit<PlanLimit, 'at' | 'status'> & { status?: PlanLimit['status'] }): PlanLimit[] {
    const previous = this.limits().find((l) => l.window === reading.window)
    const same = sameWindow(previous, reading)
    const utilization = reading.utilization ?? (same ? previous.utilization : null)
    const eased = same && reading.utilization != null && previous.utilization != null && reading.utilization < previous.utilization
    const status = reading.status ?? (same && !eased ? previous.status : 'allowed')
    const limit: PlanLimit = { ...reading, status, utilization, at: Date.now() }
    this.db.run('INSERT INTO plan_limits (window, payload) VALUES (?, ?) ON CONFLICT(window) DO UPDATE SET payload = excluded.payload', limit.window, JSON.stringify(limit))
    return this.limits()
  }

  /** Which context sections the worktree includes, or null when it has never been curated. */
  selection(worktreeId: string): Record<string, boolean> | null {
    const row = this.db.get<{ selection: string }>('SELECT selection FROM context_selection WHERE worktree_id = ?', worktreeId)
    return row ? JSON.parse(row.selection) : null
  }

  setSelection(worktreeId: string, selection: Record<string, boolean>): void {
    this.db.run(
      'INSERT INTO context_selection (worktree_id, selection) VALUES (?, ?) ON CONFLICT(worktree_id) DO UPDATE SET selection = excluded.selection',
      worktreeId, JSON.stringify(selection),
    )
  }

  list(worktreeId?: string): Session[] {
    const rows = worktreeId
      ? this.db.all('SELECT * FROM sessions WHERE worktree_id = ? ORDER BY sort, created_at', worktreeId)
      : this.db.all('SELECT * FROM sessions ORDER BY sort, created_at')
    return rows.map(toSession)
  }

  get(id: string): Session | undefined {
    const row = this.db.get('SELECT * FROM sessions WHERE id = ?', id)
    return row ? toSession(row) : undefined
  }

  /** A workflow step's session keeps the title it was given, the way a renamed one does. */
  insert(worktreeId: string, from: NewSession = {}): Session {
    const id = randomUUID()
    const count = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE worktree_id = ?', worktreeId)?.n ?? 0
    const order = this.db.get<{ n: number }>('SELECT COALESCE(MAX(sort), -1) + 1 AS n FROM sessions WHERE worktree_id = ?', worktreeId)?.n ?? 0
    this.db.run(
      'INSERT INTO sessions (id, worktree_id, title, harness, acp_session_id, state, sort, created_at, closed_at, title_locked, origin, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)',
      id, worktreeId, from.title ?? `session ${count + 1}`, 'claude', from.acpSessionId ?? null, 'idle', order, Date.now(),
      from.origin ? 1 : 0, from.origin ? JSON.stringify(from.origin) : null, from.mode ?? null,
    )
    return this.get(id)!
  }

  /**
   * A person's session in the source's worktree, after the source's tabs, carrying on from its Claude session with a
   * copy of its transcript, settings and context window. Its title is Gouda's, so Claude's own doesn't replace it.
   * A branch, taken while a turn is under way, leaves out the tool calls and requests still open in it, which the
   * branch never sees the end of.
   */
  fork(source: Session, kind: 'fork' | 'branch' = 'fork'): Session {
    const id = randomUUID()
    const settled = kind === 'branch'
      ? ` AND NOT (json_extract(payload, '$.type') = 'tool' AND json_extract(payload, '$.tool.status') IN ('pending', 'running'))
          AND NOT (json_extract(payload, '$.type') = 'request' AND json_extract(payload, '$.resolution') IS NULL)`
      : ''
    this.db.transaction(() => {
      const order = this.db.get<{ n: number }>('SELECT COALESCE(MAX(sort), -1) + 1 AS n FROM sessions WHERE worktree_id = ?', source.worktreeId)?.n ?? 0
      this.db.run(
        `INSERT INTO sessions (id, worktree_id, title, harness, acp_session_id, state, sort, created_at, closed_at, title_locked, title_generated, fork_of,
          commands, context_used, context_size, mode, modes, model, models, effort, efforts)
        SELECT ?, worktree_id, ?, harness, NULL, 'idle', ?, ?, NULL, 0, 1, acp_session_id,
          commands, context_used, context_size, mode, modes, model, models, effort, efforts FROM sessions WHERE id = ?`,
        id, `${source.title} (${kind})`, order, Date.now(), source.id,
      )
      this.db.run(`INSERT INTO events (session_id, seq, payload, at) SELECT ?, seq, payload, at FROM events WHERE session_id = ?${settled}`, id, source.id)
    })
    return this.get(id)!
  }

  /** The Claude session a fork branches from, until it has a turn of its own. */
  forkOf(id: string): string | null {
    return this.db.get<{ fork_of: string | null }>('SELECT fork_of FROM sessions WHERE id = ?', id)?.fork_of ?? null
  }

  /** The fork's own Claude session has a turn in it, so it no longer needs the one it branched from. */
  forked(id: string): void {
    this.db.run('UPDATE sessions SET fork_of = NULL WHERE id = ?', id)
  }

  /** Whether the session has been sent a prompt. */
  prompted(id: string): boolean {
    return this.db.get("SELECT 1 FROM events WHERE session_id = ? AND json_extract(payload, '$.type') = 'user_message'", id) != null
  }

  update(id: string, patch: Partial<Pick<Session, 'title' | 'acpSessionId' | 'state' | 'closedAt'>>): Session {
    const next = { ...this.get(id)!, ...patch }
    this.db.run('UPDATE sessions SET title = ?, acp_session_id = ?, state = ?, closed_at = ? WHERE id = ?', next.title, next.acpSessionId, next.state, next.closedAt, id)
    return next
  }

  setUnread(id: string, unread: boolean): Session {
    this.db.run('UPDATE sessions SET unread = ? WHERE id = ?', unread ? 1 : 0, id)
    return this.get(id)!
  }

  /** A title the user chose. Claude's own titles no longer replace it. */
  rename(id: string, title: string): Session {
    this.db.run('UPDATE sessions SET title = ?, title_locked = 1 WHERE id = ?', title, id)
    return this.get(id)!
  }

  /** Adds to what the session has spent. */
  spend(id: string, usage: Partial<Usage>): void {
    this.db.run(
      `UPDATE sessions SET input_tokens = input_tokens + ?, cache_read_tokens = cache_read_tokens + ?, output_tokens = output_tokens + ?,
        cost_usd = ROUND(cost_usd + ?, 6), turns = turns + ? WHERE id = ?`,
      usage.inputTokens ?? 0, usage.cacheReadTokens ?? 0, usage.outputTokens ?? 0, usage.costUsd ?? 0, usage.turns ?? 0, id,
    )
  }

  /** The permission mode the session runs in, and the ones Claude offers it when they're known. */
  setMode(id: string, mode: string, available?: PermissionMode[]): Session {
    if (available) this.db.run('UPDATE sessions SET mode = ?, modes = ? WHERE id = ?', mode, JSON.stringify(available), id)
    else this.db.run('UPDATE sessions SET mode = ? WHERE id = ?', mode, id)
    return this.get(id)!
  }

  setConfig(id: string, config: SessionConfig): Session {
    const json = (value: unknown) => (value == null ? value : JSON.stringify(value))
    const columns = Object.entries({ model: config.model, models: json(config.models), effort: config.effort, efforts: json(config.efforts) })
      .filter(([, value]) => value !== undefined)
    if (columns.length) this.db.run(`UPDATE sessions SET ${columns.map(([name]) => `${name} = ?`).join(', ')} WHERE id = ?`, ...columns.map(([, value]) => value as string | null), id)
    return this.get(id)!
  }

  setContextWindow(id: string, used: number, size: number): void {
    this.db.run('UPDATE sessions SET context_used = ?, context_size = ? WHERE id = ?', used, size, id)
  }

  /** The running cost Claude last reported for the session, which its next report carries on from. */
  costSeen(id: string): number {
    return this.db.get<{ cost_seen: number }>('SELECT cost_seen FROM sessions WHERE id = ?', id)?.cost_seen ?? 0
  }

  setCostSeen(id: string, cost: number): void {
    this.db.run('UPDATE sessions SET cost_seen = ? WHERE id = ?', cost, id)
  }

  /** A title Claude's adapter reports, which neither the user's title nor a written one gives way to. */
  claudeTitle(id: string, title: string): Session | null {
    return this.#retitle(id, title, 'UPDATE sessions SET title = ? WHERE id = ? AND title_locked = 0 AND title_generated = 0')
  }

  /** A title written from the session's first prompt, which the user's title still wins over. */
  writtenTitle(id: string, title: string): Session | null {
    return this.#retitle(id, title, 'UPDATE sessions SET title = ?, title_generated = 1 WHERE id = ? AND title_locked = 0')
  }

  #retitle(id: string, title: string, sql: string): Session | null {
    const before = this.get(id)
    if (!before) return null
    this.db.run(sql, title, id)
    const after = this.get(id)!
    return after.title === before.title ? null : after
  }

  /** A person's session nobody has titled, which hasn't been prompted yet. */
  untitled(id: string): boolean {
    const row = this.db.get('SELECT 1 FROM sessions WHERE id = ? AND title_locked = 0 AND title_generated = 0 AND origin IS NULL', id)
    return row != null && !this.prompted(id)
  }

  /** Nothing is live after a restart, so whatever a session was doing, it's idle now, and none is shared. */
  resetStates(): void {
    this.db.run("UPDATE sessions SET state = 'idle' WHERE state != 'idle'")
    this.db.run('UPDATE sessions SET remote = NULL WHERE remote IS NOT NULL')
  }

  setRemote(id: string, remote: RemoteControl | null): Session {
    this.db.run('UPDATE sessions SET remote = ? WHERE id = ?', remote ? JSON.stringify(remote) : null, id)
    return this.get(id)!
  }

  deleteForWorktree(worktreeId: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM events WHERE session_id IN (SELECT id FROM sessions WHERE worktree_id = ?)', worktreeId)
      this.db.run('DELETE FROM sessions WHERE worktree_id = ?', worktreeId)
      this.db.run('DELETE FROM context_selection WHERE worktree_id = ?', worktreeId)
    })
  }

  events(sessionId: string): AgentEventRecord[] {
    return this.db
      .all<{ seq: number; payload: string; at: number }>('SELECT seq, payload, at FROM events WHERE session_id = ? ORDER BY seq', sessionId)
      .map((row) => ({ sessionId, seq: row.seq, event: JSON.parse(row.payload) as AgentEvent, at: row.at }))
  }

  /** When anything last happened in the session's transcript, or null before anything has. */
  lastActivity(sessionId: string): number | null {
    return this.db.get<{ at: number | null }>('SELECT MAX(at) AS at FROM events WHERE session_id = ?', sessionId)?.at ?? null
  }

  event(sessionId: string, seq: number): AgentEventRecord | undefined {
    const row = this.db.get<{ payload: string; at: number }>('SELECT payload, at FROM events WHERE session_id = ? AND seq = ?', sessionId, seq)
    return row ? { sessionId, seq, event: JSON.parse(row.payload) as AgentEvent, at: row.at } : undefined
  }

  /**
   * What Home shows of the session, read from the end of its transcript rather than all of it. Only one that's working,
   * waiting, failed or unread says more than when it was last active. `requestSeq` is the row of the request it waits on.
   */
  glance(session: Session, requestSeq: number | undefined): SessionGlance {
    const id = session.id
    const activeAt = this.db.get<{ at: number }>('SELECT at FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 1', id)?.at ?? session.createdAt
    const quiet: SessionGlance = { sessionId: id, activeAt, turnAt: null, endedAt: null, files: 0, tool: null, plan: null, request: null, error: null }
    if (session.state === 'idle' && !session.unread) return quiet
    const last = (type: AgentEvent['type']) =>
      this.db.get<{ seq: number; payload: string; at: number }>(
        "SELECT seq, payload, at FROM events WHERE session_id = ? AND json_extract(payload, '$.type') = ? ORDER BY seq DESC LIMIT 1",
        id,
        type,
      )
    const prompt = last('user_message')
    const since = prompt?.seq ?? 0
    const ended = last('turn_completed')
    const working = session.state === 'running' || session.state === 'needs_input'
    const toolRow = working ? last('tool') : undefined
    const tool = toolRow && toolRow.seq > since ? (JSON.parse(toolRow.payload) as { tool: AgentToolCall }).tool : null
    const planRow = working ? last('plan') : undefined
    const errorRow = session.state === 'error' ? last('error') : undefined
    const files = session.unread
      ? (this.db.get<{ n: number }>(
        "SELECT COUNT(DISTINCT json_extract(payload, '$.path')) AS n FROM events WHERE session_id = ? AND seq > ? AND json_extract(payload, '$.type') = 'file_change'",
        id,
        since,
      )?.n ?? 0)
      : 0
    const request = requestSeq == null ? undefined : this.event(id, requestSeq)
    return {
      ...quiet,
      turnAt: prompt?.at ?? null,
      endedAt: ended && ended.seq > since ? ended.at : null,
      files,
      tool: tool && tool.status !== 'completed' && tool.status !== 'failed' ? glanceTool(tool) : null,
      plan: planRow ? planProgress((JSON.parse(planRow.payload) as { entries: Array<{ status: string }> }).entries) : null,
      request: request?.event.type === 'request' ? { ...request.event, at: request.at } : null,
      error: errorRow ? (JSON.parse(errorRow.payload) as { message: string }).message : null,
    }
  }

  append(sessionId: string, event: AgentEvent): AgentEventRecord {
    const seq = (this.db.get<{ n: number }>('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM events WHERE session_id = ?', sessionId)?.n) ?? 1
    const at = Date.now()
    this.db.run('INSERT INTO events (session_id, seq, payload, at) VALUES (?, ?, ?, ?)', sessionId, seq, JSON.stringify(event), at)
    return { sessionId, seq, event, at }
  }

  rewrite(record: AgentEventRecord): void {
    this.db.run('UPDATE events SET payload = ? WHERE session_id = ? AND seq = ?', JSON.stringify(record.event), record.sessionId, record.seq)
  }

  close(): void {
    this.db.close()
  }
}
