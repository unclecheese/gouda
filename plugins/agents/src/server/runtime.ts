import type { ContentBlock } from '@agentclientprotocol/sdk'
import { randomUUID } from 'node:crypto'
import { roundCost, startedByPerson, STEP_SETTINGS_FIXED, type Session, type SessionState, type Usage } from '@gouda/protocol/domain.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { badRequest, conflict, HttpError, notFound } from '@gouda/server/http.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import type { ClaudeGenerator } from '@gouda/server/claude.ts'
import type { AgentCommand, AgentEvent, AgentEventRecord, AgentToolCall, AgentToolImage, QueueChanged, QueuedPrompt } from '../contract/events.ts'
import { addUsage, NO_USAGE, type TurnRequest, type TurnResult, type TurnStatus } from '../contract/turns.ts'
import type { SessionGlance } from '../contract/glance.ts'
import { RemoteControlUnsupported, startAcpSession, type DriverSession, type TurnReply } from './acp-session.ts'
import type { ImageBlock } from './attachments.ts'
import type { AcpLaunch } from './harness.ts'
import { HarnessUnavailable } from './harness.ts'
import type { PromptFiles } from './prompt-files.ts'
import type { ToolAccess } from './mcp.ts'
import { ASK_OPTIONS, type AgentToolAsk, type AgentToolCaller } from './tools.ts'
import { blockMismatch, continuationPrompt, MAX_CONTINUATIONS, parseStructuredResult, turnText, validResultSchema } from './result-contract.ts'
import { Eviction } from './eviction.ts'
import type { NewSession, SessionStore } from './store.ts'
import { SessionTitles } from './titles.ts'
import type { LimitsTracker } from './usage.ts'

/**
 * A queued prompt with the files sent with it, which only the turn it starts reads. Once it's sent into the turn under
 * way, `reply` settles with how the turn carries on from it.
 */
type Queued = Omit<QueuedPrompt, 'files' | 'sent'> & { attached?: PromptFiles; reply?: Promise<TurnReply> }

const shownQueued = ({ attached, reply, ...prompt }: Queued): QueuedPrompt => ({
  ...prompt,
  ...(attached?.shown.length ? { files: attached.shown } : {}),
  ...(reply ? { sent: true } : {}),
})

type Live = {
  driver: DriverSession | null
  starting: Promise<DriverSession> | null
  /** The driver stopped for sitting idle, until it has exited. The next driver waits for it. */
  releasing: Promise<void> | null
  turn: boolean
  /** The turn under way, settling with what it spent once it has ended. */
  ending: Promise<Usage> | null
  /** What the turn under way has spent so far. */
  spent: Usage
  /** Told what the session's last turn turns out to have spent once it has ended. */
  late: ((usage: Partial<Usage>) => void) | null
  /** The row that ended the session's last turn, which carries what that turn spent. */
  completed: number | null
  /** The next driver starts the session with only tools that read. */
  readOnly?: boolean
  /** The running driver's way to Gouda's tools, revoked when it stops. */
  access: ToolAccess | null
  /** Set once the session is stopping: no driver starts for it, and one already starting is stopped rather than handed out. */
  stopped: boolean
  /** Set when an interrupt arrives before the turn reached the agent. */
  cancelled: boolean
  pending: Map<string, number>
  /** The cards Gouda raised for calls to its tools that ask, each told the user's answer. */
  asks: Map<string, (resolution: unknown) => void>
  /**
   * Prompts waiting on the turn, delivered in order unless the turn is interrupted or fails: first those sent into it,
   * which Claude reads at its next step, then those waiting for it to end.
   */
  queue: Queued[]
  error: boolean
  message: { type: string; messageId: string; seq: number } | null
  /** Each tool call's transcript row, with what the agent gave it, so updates that leave some of it out are labelled too. */
  tools: Map<string, { seq: number } & Pick<AgentToolCall, 'title' | 'input' | 'status' | 'output'>>
  changes: Map<string, number>
  planSeq: number | null
  /** Remote Control shares the session, which keeps its driver running. */
  remote: boolean
  /** The state Remote Control's connection was last reported in, while the driver runs. */
  bridge: string | null
  /** Told to Claude with the session's next prompt: that it branched off a session still working. */
  note: string | null
  /**
   * What keeps the driver running between Gouda's turns: a turn Claude started itself, its background tasks, and the
   * wakeups or crons it has set. Each driver starts with none.
   */
  claude: { working: boolean; taskIds: Set<string>; crons: number }
}

export type RuntimeDeps = {
  store: SessionStore
  events: EventBus
  /** The plan limits, told the readings Claude sends during turns and when each turn ends. */
  limits: LimitsTracker
  /** The working directory for a worktree's sessions. */
  cwdFor(worktreeId: string): string
  /** Text to append to Claude's system prompt for a worktree's sessions, or null for none. */
  contextFor(worktreeId: string): Promise<string | null>
  launch(): AcpLaunch
  env: NodeJS.ProcessEnv
  /** Tracks each agent's process group, so the service stops it when it closes. */
  processes?: ProcessRegistry
  /**
   * The permission mode a session Gouda starts for a person runs in, or none for Claude's own default. A picked-up
   * session keeps the one Claude reports.
   */
  defaultMode?(): string | undefined
  /** Opens Gouda's tools to a session's Claude while its driver runs. */
  grantTools?(caller: AgentToolCaller, readOnly: boolean): ToolAccess
  /** How a tool call reads in the transcript, for calls to Gouda's own tools. */
  labelTool?(tool: AgentToolCall): AgentToolCall
  /** How a permission request reads, for calls to Gouda's own tools. */
  askTool?(title: string, rawInput: unknown, caller: AgentToolCaller): AgentToolAsk | null
  /** Keeps an image a tool call in the worktree showed, out of the transcript. */
  saveImage?(worktreeId: string, image: ImageBlock): AgentToolImage | null
  /** How long a session sits idle before its driver stops. */
  idleMs?: number
  /** How many drivers run at once before the least recently used idle one stops. */
  maxDrivers?: number
  /** Asks Claude for a session's title from its first prompt. Without it, sessions keep the titles Claude's adapter gives them. */
  generate?: ClaudeGenerator
}

const REFUSED = "Claude declined this request. Rephrase the step's prompt."
const NO_REPLY = 'Claude ended its turn without a reply.'
const NO_RESULT = 'Claude ended its turn without a fenced `json` block matching the schema.'
const MISMATCH = "Claude's fenced `json` block doesn't match the schema."
const BAD_SCHEMA = "The schema isn't one Claude's reply can be checked against."
const CLAIMED = 'Another caller is already waiting on a turn in that session.'
const STOPPED = 'The session stopped before Claude started.'
const branchNote = (title: string) =>
  `Gouda branched this session off "${title}" while you were still working on the request before this one. That work carries on there, in this same worktree, so expect its changes and leave it to that session. Do only what this message asks.`
/** How often, at most, a session is republished for what it spends alone. */
const USAGE_INTERVAL_MS = 1000
/** The built-in tools a session held to looking may use. */
const READ_TOOLS = ['Read', 'Grep', 'Glob']

const ended = (sessionId: string, status: TurnStatus, fields: Partial<Omit<TurnResult, 'status' | 'sessionId'>> = {}): TurnResult =>
  ({ status, text: '', structured: null, sessionId, usage: NO_USAGE, ...fields })

const startedByRun = (session: Session, runId: string) => session.origin?.kind === 'workflow' && session.origin.runId === runId

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const defined = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== '')) as Partial<T>

export class AgentRuntime {
  readonly #deps: RuntimeDeps
  readonly #live = new Map<string, Live>()
  /** Whoever is waiting on a session's turn through `executeTurn`, told about each row it writes. */
  readonly #observers = new Map<string, (record: AgentEventRecord) => void>()
  /** Sessions republished for what they spent within the last interval, and whether they've spent more since. */
  readonly #usageShown = new Map<string, { changed: boolean; timer: NodeJS.Timeout }>()
  readonly #eviction: Eviction
  readonly #titles: SessionTitles | null

  constructor(deps: RuntimeDeps) {
    this.#deps = deps
    deps.store.resetStates()
    this.#titles = deps.generate
      ? new SessionTitles({
          generate: deps.generate,
          apply: (sessionId, title) => {
            const session = deps.store.writtenTitle(sessionId, title)
            if (session) this.#publishSession(session)
          },
        })
      : null
    this.#eviction = new Eviction({
      idleMs: deps.idleMs,
      maxDrivers: deps.maxDrivers,
      idle: (sessionId) => this.#idle(this.#live.get(sessionId)),
      running: (sessionId) => this.#live.get(sessionId)?.driver != null,
      release: (sessionId) => void this.#release(sessionId),
    })
  }

  list(worktreeId?: string): Session[] {
    return this.#deps.store.list(worktreeId)
  }

  commands(sessionId: string): AgentCommand[] {
    this.#session(sessionId)
    return this.#deps.store.commands(sessionId)
  }

  /** What Home shows of each open session. */
  glances(): SessionGlance[] {
    return this.#deps.store
      .list()
      .filter((session) => session.closedAt == null)
      .map((session) => this.#deps.store.glance(session, [...(this.#live.get(session.id)?.pending.values() ?? [])].at(-1)))
  }

  transcript(sessionId: string): AgentEventRecord[] {
    this.#session(sessionId)
    return this.#deps.store.events(sessionId)
  }

  /** Starts a session, or picks up a Claude Code session started elsewhere and replays its history. */
  create(worktreeId: string, from?: NewSession): Session {
    const session = this.#insert(worktreeId, { ...from, mode: from?.acpSessionId ? undefined : this.#deps.defaultMode?.() })
    void this.#ensureDriver(session.id).catch(() => undefined)
    return session
  }

  /**
   * Starts a session in the same worktree that carries on from this one's conversation, showing its transcript so
   * far. Claude branches its own session, so neither one's later turns reach the other.
   */
  fork(sessionId: string): Session {
    const source = this.#session(sessionId)
    if (this.#live.get(sessionId)?.turn) throw conflict('turn_active', 'Claude is still working. Wait, or interrupt it, before forking.')
    if (!source.acpSessionId || !this.#deps.store.prompted(sessionId)) throw conflict('nothing_to_fork', 'There’s no conversation to fork yet.')
    const session = this.#deps.store.fork(source)
    this.#write(session.id, { type: 'diagnostic', level: 'info', message: `Forked from ${source.title}.` })
    this.#publishSession(session)
    void this.#ensureDriver(session.id).catch(() => undefined)
    return session
  }

  /**
   * Starts a queued prompt now instead, in a session that carries on from this one's conversation as it stands,
   * turn under way and all. That turn carries on here, and the branch is titled from its prompt.
   */
  branch(sessionId: string, promptId: string): Session {
    const source = this.#session(sessionId)
    const live = this.#live.get(sessionId)
    const queued = live?.queue.find((q) => q.id === promptId)
    if (!live || !queued) throw conflict('prompt_gone', 'That prompt is no longer queued.')
    if (queued.reply) throw conflict('prompt_sent', 'Claude already has that prompt.')
    if (!source.acpSessionId) throw conflict('nothing_to_fork', 'Claude is still starting. Branch once it’s under way.')
    const session = this.#branchOff(source, queued.text, queued.attached)
    this.#setQueue(sessionId, live, live.queue.filter((q) => q.id !== promptId))
    return session
  }

  /**
   * Starts `text` in a session that carries on from this one's conversation as it stands, turn under way and all, or
   * with nothing written, a session ready for its first prompt. A turn under way carries on here.
   */
  branchFrom(sessionId: string, text: string, files?: PromptFiles): Session {
    const source = this.#session(sessionId)
    if (source.closedAt != null) throw conflict('session_closed', 'That session is closed.')
    if (!source.acpSessionId || !this.#deps.store.prompted(sessionId)) throw conflict('nothing_to_fork', 'There’s no conversation to branch yet. Send it here instead.')
    return this.#branchOff(source, text, files)
  }

  /**
   * A session carrying on from `source`'s conversation, sent `text` as its first prompt when there is some. While
   * Claude is still working in `source`, the new session's first prompt says so.
   */
  #branchOff(source: Session, text: string, files?: PromptFiles): Session {
    const working = this.#live.get(source.id)?.turn === true
    const session = this.#deps.store.fork(source, working ? 'branch' : 'fork')
    this.#write(session.id, { type: 'diagnostic', level: 'info', message: working ? `Branched from ${source.title} while Claude was still working there.` : `Forked from ${source.title}.` })
    this.#publishSession(session)
    void this.#ensureDriver(session.id).catch(() => undefined)
    const note = working ? branchNote(source.title) : undefined
    if (text.trim() || files?.blocks.length) {
      void this.#start(session.id, text, undefined, files, note)
      this.#titles?.start(session.id, text, this.#deps.cwdFor(session.worktreeId))
    } else if (note) {
      this.#liveFor(session.id).note = note
    }
    return this.#session(session.id)
  }

  #insert(worktreeId: string, from?: NewSession): Session {
    const session = this.#deps.store.insert(worktreeId, from)
    this.#publishSession(session)
    return session
  }

  /** The user has looked at the session since its last turn ended. */
  seen(sessionId: string): Session {
    const session = this.#session(sessionId)
    if (!session.unread) return session
    const next = this.#deps.store.setUnread(sessionId, false)
    this.#publishSession(next)
    return next
  }

  /** Claude wants the user to look at the session, so it's unread until they do. */
  markUnread(sessionId: string): Session {
    const session = this.#session(sessionId)
    if (session.unread) return session
    const next = this.#deps.store.setUnread(sessionId, true)
    this.#publishSession(next)
    return next
  }

  rename(sessionId: string, title: string): Session {
    if (!title.trim()) throw badRequest('invalid_title', 'Give the session a title.')
    this.#session(sessionId)
    const session = this.#deps.store.rename(sessionId, title.trim())
    this.#publishSession(session)
    return session
  }

  /**
   * Runs the session in another of the permission modes Claude offers it, now if Claude is running and
   * whenever it starts again. A workflow step's session keeps the mode its step runs in.
   */
  async setMode(sessionId: string, mode: string): Promise<Session> {
    const session = this.#session(sessionId)
    if (session.origin) throw conflict('mode_fixed', STEP_SETTINGS_FIXED)
    if (session.closedAt != null) throw conflict('session_closed', 'That session is closed.')
    if (!session.modes?.some((m) => m.id === mode)) throw badRequest('invalid_mode', 'Claude doesn’t offer that permission mode in this session.')
    const live = this.#live.get(sessionId)
    const driver = live?.driver ?? (await live?.starting?.catch(() => null))
    await driver?.setMode(mode)
    const updated = this.#deps.store.setMode(sessionId, mode)
    this.#publishSession(updated)
    return updated
  }

  /**
   * Runs the session on another of the models Claude offers it, or at another of its model's effort levels, now if
   * Claude is running and whenever it starts again. A workflow step's session keeps the ones its step runs with.
   */
  async setConfig(sessionId: string, key: 'model' | 'effort', value: string): Promise<Session> {
    const session = this.#session(sessionId)
    if (session.origin) throw conflict('settings_fixed', STEP_SETTINGS_FIXED)
    if (session.closedAt != null) throw conflict('session_closed', 'That session is closed.')
    if (key === 'model' && !session.models?.some((m) => m.id === value)) throw badRequest('invalid_model', 'Claude doesn’t offer that model in this session.')
    if (key === 'effort' && !session.efforts?.some((e) => e.id === value)) throw badRequest('invalid_effort', 'The session’s model doesn’t offer that effort level.')
    const live = this.#live.get(sessionId)
    const driver = live?.driver ?? (await live?.starting?.catch(() => null))
    if (driver) await driver.setConfig(key, value)
    else this.#publishSession(this.#deps.store.setConfig(sessionId, { [key]: value }))
    return this.#session(sessionId)
  }

  /**
   * Shares the session to claude.ai through Remote Control, starting Claude for it when it isn't running, or stops
   * sharing it. While it's shared, its Claude keeps running however long it sits idle.
   */
  async setRemote(sessionId: string, enabled: boolean): Promise<Session> {
    const session = this.#session(sessionId)
    if (session.origin) throw conflict('remote_fixed', 'A workflow step’s session can’t be shared.')
    if (session.closedAt != null) throw conflict('session_closed', 'That session is closed.')
    const live = this.#liveFor(sessionId)
    if (!enabled) {
      const driver = live.driver ?? (await live.starting?.catch(() => null))
      if (driver && live.remote) await driver.remoteControl(false).catch(() => null)
      this.#unshare(sessionId, live)
      if (live.driver) this.#eviction.idleLater(sessionId)
      return this.#session(sessionId)
    }
    const driver = await this.#ensureDriver(sessionId)
    let shared: { url: string } | null
    try {
      shared = await driver.remoteControl(true, session.title)
    } catch (error) {
      if (error instanceof RemoteControlUnsupported) throw conflict('remote_unsupported', error.message)
      throw new HttpError(502, 'remote_failed', `Remote Control didn’t start. ${errorText(error)}`)
    }
    live.remote = true
    this.#eviction.cancel(sessionId)
    const updated = this.#deps.store.setRemote(sessionId, { url: shared!.url, state: live.bridge ?? 'connecting' })
    this.#publishSession(updated)
    return updated
  }

  /** Forgets that the session is shared, as it isn't once its driver stops. */
  #unshare(sessionId: string, live: Live): void {
    live.remote = false
    live.bridge = null
    if (this.#deps.store.get(sessionId)?.remote) this.#publishSession(this.#deps.store.setRemote(sessionId, null))
  }

  /** Starts a turn and returns once it's under way; the reply streams over events. A session's first prompt titles it. */
  prompt(sessionId: string, text: string, files?: PromptFiles): void {
    const untitled = this.#titles != null && this.#deps.store.untitled(sessionId)
    const live = this.#live.get(sessionId)
    const note = live?.note ?? undefined
    void this.#start(sessionId, text, undefined, files, note)
    if (live) live.note = null
    if (untitled) this.#titles!.start(sessionId, text, this.#deps.cwdFor(this.#session(sessionId).worktreeId))
  }

  /**
   * Runs one turn and waits for it to end, in a new session tagged with where it came from or in the
   * one given. A turn that ends without the reply asked for is told to carry on, up to twice. Resolves
   * with how the turn ended rather than throwing. Only one caller at a time waits on a session's turn.
   */
  async executeTurn(request: TurnRequest): Promise<TurnResult> {
    let sessionId = request.sessionId ?? ''
    if (request.schema && !validResultSchema(request.schema)) return ended(sessionId, 'error', { error: BAD_SCHEMA })
    let turn: Promise<Usage>
    let from: number
    let usage = NO_USAGE
    let claimed = false
    try {
      const block = await this.#deps.contextFor(request.worktreeId)
      const session = request.sessionId ? this.#reopen(request.sessionId, request.worktreeId) : this.#insert(request.worktreeId, { title: request.title, origin: request.origin })
      sessionId = session.id
      if (this.#observers.has(sessionId)) return ended(sessionId, 'error', { error: CLAIMED })
      this.#observers.set(sessionId, request.onEvent ?? (() => undefined))
      claimed = true
      from = this.#lastSeq(sessionId)
      if (request.readOnly) this.#liveFor(sessionId).readOnly = true
      turn = this.#start(sessionId, turnText(request.prompt, request.schema, request.context ?? [], block), request.onLateUsage)
    } catch (error) {
      if (claimed) this.#observers.delete(sessionId)
      return ended(sessionId, 'error', { error: errorText(error) })
    }
    const cancel = () => void this.cancel(sessionId).catch(() => undefined)
    request.signal.addEventListener('abort', cancel, { once: true })
    if (request.signal.aborted) cancel()
    // The reminders to carry on are part of the turn they remind, so however many there were it counts once.
    const spent = () => ({ ...usage, turns: Math.min(usage.turns, 1) })
    try {
      for (let reminders = 0; ; reminders++) {
        usage = addUsage(usage, await turn)
        const result = { ...this.#turnResult(sessionId, from, request), usage: spent() }
        if (result.status !== 'malformed' || reminders === MAX_CONTINUATIONS || request.signal.aborted) return result
        from = this.#lastSeq(sessionId)
        try {
          turn = this.#start(sessionId, continuationPrompt(request.schema, blockMismatch(result.text, request.schema)), request.onLateUsage)
        } catch {
          // A prompt someone queued in the session took the turn first.
          return result
        }
      }
    } catch (error) {
      return ended(sessionId, 'error', { error: errorText(error), usage: spent() })
    } finally {
      request.signal.removeEventListener('abort', cancel)
      this.#observers.delete(sessionId)
    }
  }

  #lastSeq(sessionId: string): number {
    return this.#deps.store.events(sessionId).at(-1)?.seq ?? 0
  }

  /** How the turn after `from` ended, from the rows it wrote. A prompt queued behind it starts the next turn straight away. */
  #turnResult(sessionId: string, from: number, request: TurnRequest): TurnResult {
    let text = ''
    let stopReason: string | undefined
    let failure: string | undefined
    for (const { seq, event } of this.#deps.store.events(sessionId)) {
      if (seq <= from) continue
      if (event.type === 'assistant_message') text = event.text
      else if (event.type === 'error') failure = event.message
      else if (event.type === 'turn_completed') {
        stopReason = event.stopReason
        break
      }
    }
    if (request.signal.aborted || stopReason === 'cancelled') return ended(sessionId, 'cancelled', { text })
    if (failure) return ended(sessionId, 'error', { text, error: failure })
    // A declined turn has nothing to read, and telling Claude to carry on would only ask again.
    if (stopReason === 'refusal') return ended(sessionId, 'refused', { text, error: REFUSED })
    text = text.trim()
    if (!text) return ended(sessionId, 'malformed', { error: NO_REPLY })
    const structured = parseStructuredResult(text, request.schema)
    if (request.schema && structured == null) {
      const mismatch = blockMismatch(text, request.schema)
      return ended(sessionId, 'malformed', { text, error: mismatch ? `${MISMATCH}\n${mismatch}` : NO_RESULT })
    }
    return ended(sessionId, 'ok', { text, structured })
  }

  /**
   * Validates and starts a turn, returning the turn itself to whoever wants to wait on it. `late` hears what
   * the turn spends after it has ended, until the session's next turn starts. `note` follows the prompt to Claude,
   * and the transcript leaves it out.
   */
  #start(sessionId: string, text: string, late?: (usage: Partial<Usage>) => void, files?: PromptFiles, note?: string): Promise<Usage> {
    const session = this.#session(sessionId)
    if (session.closedAt != null) throw conflict('session_closed', 'That session is closed.')
    if (!text.trim() && !files?.blocks.length) throw badRequest('empty_prompt', 'Say something first.')
    const live = this.#liveFor(sessionId)
    if (live.turn) throw conflict('turn_active', 'Claude is still working. Wait, or interrupt it first.')
    live.turn = true
    live.cancelled = false
    live.error = false
    live.planSeq = null
    live.message = null
    live.spent = NO_USAGE
    live.late = late ?? null
    live.completed = null
    this.#eviction.touch(sessionId)
    this.#write(sessionId, { type: 'user_message', text, ...(files?.shown.length ? { files: files.shown } : {}) })
    this.#recompute(sessionId)
    live.ending = this.#runTurn(sessionId, note ? [text, note].filter((part) => part.trim()).join('\n\n') : text, files?.blocks)
    return live.ending
  }

  /**
   * Prompts the session now, or queues it when Claude is busy: after the current turn, or with `now`, into it for
   * Claude to read at its next step, once Claude is under way.
   */
  send(sessionId: string, text: string, files?: PromptFiles, now = false): { queued: boolean } {
    const session = this.#session(sessionId)
    if (session.closedAt != null) throw conflict('session_closed', 'That session is closed.')
    if (!text.trim() && !files?.blocks.length) throw badRequest('empty_prompt', 'Say something first.')
    const live = this.#liveFor(sessionId)
    if (!live.turn) {
      this.prompt(sessionId, text, files)
      return { queued: false }
    }
    const id = randomUUID()
    this.#setQueue(sessionId, live, [...live.queue, { id, text, ...(files ? { attached: files } : {}) }])
    if (now) this.#sendNow(sessionId, live, id)
    return { queued: true }
  }

  /** Sends a queued prompt into the turn under way, for Claude to read at its next step rather than after the turn. */
  interject(sessionId: string, promptId: string): void {
    this.#session(sessionId)
    const live = this.#live.get(sessionId)
    if (!live?.queue.some((q) => q.id === promptId)) throw conflict('prompt_gone', 'That prompt is no longer queued.')
    if (!this.#sendNow(sessionId, live, promptId)) throw conflict('not_started', 'Claude is still starting. Send it once it’s under way.')
  }

  /** Sends the prompt into the turn, after any sent before it, unless Claude isn't under way yet. */
  #sendNow(sessionId: string, live: Live, promptId: string): boolean {
    const queued = live.queue.find((q) => q.id === promptId)
    if (!queued || queued.reply) return true
    if (!live.turn || !live.driver?.busy) return false
    const reply = live.driver.interject(queued.text, queued.attached?.blocks)
    reply.catch(() => undefined)
    const rest = live.queue.filter((q) => q.id !== promptId)
    const waiting = rest.findIndex((q) => !q.reply)
    const at = waiting < 0 ? rest.length : waiting
    this.#setQueue(sessionId, live, [...rest.slice(0, at), { ...queued, reply }, ...rest.slice(at)])
    return true
  }

  queued(sessionId: string): QueuedPrompt[] {
    this.#session(sessionId)
    return (this.#live.get(sessionId)?.queue ?? []).map(shownQueued)
  }

  /** Takes a queued prompt back before its turn starts. */
  unqueue(sessionId: string, promptId: string): void {
    this.#session(sessionId)
    const live = this.#live.get(sessionId)
    const queued = live?.queue.find((q) => q.id === promptId)
    if (!live || !queued) throw conflict('prompt_gone', 'That prompt is no longer queued.')
    if (queued.reply) throw conflict('prompt_sent', 'Claude already has that prompt.')
    this.#setQueue(sessionId, live, live.queue.filter((q) => q.id !== promptId))
  }

  #setQueue(sessionId: string, live: Live, queue: Queued[]): void {
    if (!queue.length && !live.queue.length) return
    live.queue = queue
    this.#deps.events.publish('agents:queue', { sessionId, queue: queue.map(shownQueued) } satisfies QueueChanged)
  }

  async cancel(sessionId: string): Promise<void> {
    this.#session(sessionId)
    const live = this.#live.get(sessionId)
    if (!live?.turn) return
    live.cancelled = true
    this.#setQueue(sessionId, live, [])
    this.#withdraw(sessionId, live)
    const driver = live.driver ?? (await live.starting?.catch(() => null))
    await driver?.cancel()
  }

  resolve(sessionId: string, requestId: string, resolution: unknown): void {
    this.#session(sessionId)
    const live = this.#live.get(sessionId)
    const asked = live?.asks.get(requestId)
    if (asked) asked(resolution)
    else if (live?.driver && live.pending.has(requestId)) live.driver.resolveRequest(requestId, resolution)
    else throw conflict('request_gone', 'That request is no longer pending.')
    this.#onEvent(sessionId, { type: 'request_resolved', requestId, resolution })
  }

  /**
   * Asks the user, in the session, to allow one call to one of Gouda's tools that asks, and waits for the
   * answer. False when they turn it down, or when the call or the turn is given up first.
   */
  ask(sessionId: string, request: AgentToolAsk, signal: AbortSignal): Promise<boolean> {
    const live = this.#live.get(sessionId)
    if (!live?.turn || signal.aborted) return Promise.resolve(false)
    const requestId = randomUUID()
    const withdraw = () => this.#withdraw(sessionId, live, requestId)
    return new Promise((resolve) => {
      live.asks.set(requestId, (resolution) => {
        live.asks.delete(requestId)
        signal.removeEventListener('abort', withdraw)
        resolve((resolution as { optionId?: unknown } | null)?.optionId === 'allow')
      })
      signal.addEventListener('abort', withdraw, { once: true })
      this.#onEvent(sessionId, { type: 'request', requestId, kind: 'permission', ...request, options: ASK_OPTIONS })
    })
  }

  /** Takes back a card Gouda raised, or every one the session has open, as when its turn ends. */
  #withdraw(sessionId: string, live: Live, only?: string): void {
    for (const [requestId, asked] of live.asks) {
      if (only != null && requestId !== only) continue
      asked({ cancelled: true })
      this.#onEvent(sessionId, { type: 'request_resolved', requestId, resolution: { cancelled: true } })
    }
  }

  async close(sessionId: string): Promise<Session> {
    this.#session(sessionId)
    await this.#stop(sessionId)
    const session = this.#deps.store.update(sessionId, { closedAt: Date.now(), state: 'idle' })
    this.#publishSession(session)
    return session
  }

  /** Archive hook: stop every live session in the worktree. Their rows and transcripts stay. */
  async stopWorktree(worktreeId: string): Promise<void> {
    await Promise.all(this.#deps.store.list(worktreeId).map((s) => this.#stop(s.id)))
    for (const session of this.#deps.store.list(worktreeId)) this.#recompute(session.id)
  }

  async deleteWorktree(worktreeId: string): Promise<void> {
    await this.stopWorktree(worktreeId)
    await Promise.all(this.#deps.store.list(worktreeId).map((s) => this.#titles?.cancel(s.id)))
    this.#deps.store.deleteForWorktree(worktreeId)
    this.#deps.events.publish('agents:sessions-changed', { worktreeId })
  }

  /** Each worktree a workflow run has a session still open in, and when anything last happened in one of them there. */
  openRunSessions(): Array<{ runId: string; worktreeId: string; activeAt: number }> {
    const latest = new Map<string, { runId: string; worktreeId: string; activeAt: number }>()
    for (const session of this.#deps.store.list()) {
      if (session.closedAt != null || session.origin?.kind !== 'workflow') continue
      const at = Math.max(session.createdAt, this.#deps.store.lastActivity(session.id) ?? 0)
      const key = `${session.origin.runId}/${session.worktreeId}`
      latest.set(key, { runId: session.origin.runId, worktreeId: session.worktreeId, activeAt: Math.max(latest.get(key)?.activeAt ?? 0, at) })
    }
    return [...latest.values()]
  }

  /** Closes the sessions a workflow run started in the worktree, other than one working or waiting on an answer. A later turn opens one again. */
  async closeRunSessions(runId: string, worktreeId: string): Promise<void> {
    const open = this.#deps.store.list(worktreeId).filter((session) => startedByRun(session, runId) && session.closedAt == null)
    await Promise.all(open.filter((session) => session.state !== 'running' && session.state !== 'needs_input').map((session) => this.close(session.id)))
  }

  /**
   * Stops the Claude process behind every session a workflow run started, once the turn it is on has
   * been cancelled and has ended. The sessions stay open, and their next turn starts Claude again.
   */
  async stopRunSessions(runId: string): Promise<void> {
    const sessions = this.#deps.store.list().filter((session) => startedByRun(session, runId))
    await Promise.all(sessions.map(async ({ id }) => {
      const live = this.#live.get(id)
      if (!live) return
      if (live.turn) {
        await this.cancel(id)
        await live.ending?.catch(() => undefined)
      }
      await this.#stop(id)
      this.#recompute(id)
    }))
  }

  async shutdown(): Promise<void> {
    for (const { timer } of this.#usageShown.values()) clearTimeout(timer)
    this.#usageShown.clear()
    await Promise.all([this.#titles?.stop(), ...[...this.#live.keys()].map((id) => this.#stop(id))])
  }

  /** A session to take another turn: it must be the worktree's, and closing it doesn't end it for good. */
  #reopen(sessionId: string, worktreeId: string): Session {
    const session = this.#session(sessionId)
    if (session.worktreeId !== worktreeId) throw conflict('session_elsewhere', 'That session belongs to another worktree.')
    if (session.closedAt == null) return session
    const reopened = this.#deps.store.update(sessionId, { closedAt: null })
    this.#publishSession(reopened)
    return reopened
  }

  #session(id: string): Session {
    const session = this.#deps.store.get(id)
    if (!session) throw notFound('Session')
    return session
  }

  #liveFor(sessionId: string): Live {
    let live = this.#live.get(sessionId)
    if (!live) {
      live = { driver: null, access: null, stopped: false, starting: null, releasing: null, turn: false, ending: null, spent: NO_USAGE, late: null, completed: null, cancelled: false, pending: new Map(), asks: new Map(), queue: [], error: false, message: null, tools: new Map(), changes: new Map(), planSeq: null, remote: false, bridge: null, note: null, claude: { working: false, taskIds: new Set(), crons: 0 } }
      this.#live.set(sessionId, live)
    }
    return live
  }

  async #runTurn(sessionId: string, text: string, blocks?: ContentBlock[]): Promise<Usage> {
    const live = this.#liveFor(sessionId)
    try {
      const driver = await this.#ensureDriver(sessionId)
      if (live.cancelled) {
        this.#write(sessionId, { type: 'turn_completed', stopReason: 'cancelled' })
        return live.spent
      }
      this.#spend(sessionId, live, { turns: 1 })
      let { stopReason, tokens } = await driver.sendTurn(text, blocks)
      this.#deps.store.forked(sessionId)
      if (tokens) this.#spend(sessionId, live, tokens)
      // Claude has read the first prompt sent into the turn when the one before it settles, and carries on from there.
      for (let sent = live.queue[0]; sent?.reply && stopReason !== 'cancelled' && !live.cancelled; sent = live.queue[0]) {
        this.#setQueue(sessionId, live, live.queue.slice(1))
        this.#write(sessionId, { type: 'user_message', text: sent.text, ...(sent.attached?.shown.length ? { files: sent.attached.shown } : {}) })
        ;({ stopReason, tokens } = await sent.reply)
        if (tokens) this.#spend(sessionId, live, tokens)
      }
      live.completed = this.#write(sessionId, { type: 'turn_completed', stopReason, usage: live.spent }).seq
    } catch (error) {
      if (!live.error) this.#fail(sessionId, error)
    } finally {
      this.#withdraw(sessionId, live)
      this.#deps.limits.refresh()
      live.turn = false
      if (live.error) this.#setQueue(sessionId, live, [])
      else if (live.queue.some((q) => q.reply)) this.#setQueue(sessionId, live, live.queue.filter((q) => !q.reply))
      const [next, ...rest] = this.#live.get(sessionId) === live ? live.queue : []
      if (next) {
        this.#deliver(sessionId, next.text, next.attached)
        this.#setQueue(sessionId, live, rest)
      } else {
        this.#recompute(sessionId)
        this.#eviction.idleLater(sessionId)
      }
    }
    return live.spent
  }

  /**
   * Adds to what the session has spent, and to its turn: the one under way, or the last one, which Claude
   * can go on reporting the cost of once its response is in.
   */
  #spend(sessionId: string, live: Live, usage: Partial<Usage>): void {
    this.#deps.store.spend(sessionId, usage)
    if (live.turn) live.spent = addUsage(live.spent, usage)
    else {
      live.late?.(usage)
      this.#spendLate(sessionId, live, usage)
    }
    this.#usageChanged(sessionId)
  }

  /** Adds what Claude reports after a turn has ended to the row that ended it. */
  #spendLate(sessionId: string, live: Live, usage: Partial<Usage>): void {
    const record = live.completed == null ? undefined : this.#deps.store.event(sessionId, live.completed)
    if (record?.event.type !== 'turn_completed') return
    this.#rewrite({ ...record, event: { ...record.event, usage: addUsage(record.event.usage ?? NO_USAGE, usage) } })
  }

  /** Republishes the session as what it spends changes: straight away, then at most once an interval while it keeps changing. */
  #usageChanged(sessionId: string): void {
    const shown = this.#usageShown.get(sessionId)
    if (shown) {
      shown.changed = true
      return
    }
    const session = this.#deps.store.get(sessionId)
    if (!session) return
    this.#publishSession(session)
    const timer = setTimeout(() => {
      const changed = this.#usageShown.get(sessionId)?.changed
      this.#usageShown.delete(sessionId)
      if (changed) this.#usageChanged(sessionId)
    }, USAGE_INTERVAL_MS)
    timer.unref()
    this.#usageShown.set(sessionId, { changed: false, timer })
  }

  /**
   * Claude reports its session's cost as a running total for the process, so a turn's cost is how far
   * the total moved. A process that loaded the session carries on from the total it was left at, unless
   * its total is lower, which means it started again from nothing.
   */
  #spendCost(sessionId: string, live: Live, total: number): void {
    const seen = this.#deps.store.costSeen(sessionId)
    this.#deps.store.setCostSeen(sessionId, total)
    this.#spend(sessionId, live, { costUsd: roundCost(total >= seen ? total - seen : total) })
  }

  #deliver(sessionId: string, text: string, files?: PromptFiles): void {
    try {
      this.prompt(sessionId, text, files)
    } catch (error) {
      this.#fail(sessionId, error)
    }
  }

  #ensureDriver(sessionId: string): Promise<DriverSession> {
    const live = this.#liveFor(sessionId)
    if (live.driver) return Promise.resolve(live.driver)
    if (live.starting) return live.starting
    const session = this.#session(sessionId)
    live.starting = (async () => {
      await live.releasing
      const launch = this.#deps.launch()
      // A workflow's turns carry the worktree's context themselves, so its sessions don't repeat it here.
      const systemPrompt = session.origin ? null : await this.#deps.contextFor(session.worktreeId)
      if (live.stopped) throw new Error(STOPPED)
      const caller: AgentToolCaller = { sessionId, worktreeId: session.worktreeId, origin: session.origin ?? null }
      const access = this.#deps.grantTools?.(caller, live.readOnly === true) ?? null
      live.access = access
      const { mode, model, effort } = session.origin ? {} : this.#session(sessionId)
      let driver: DriverSession
      try {
        driver = await startAcpSession(launch, {
          cwd: this.#deps.cwdFor(session.worktreeId),
          env: this.#deps.env,
          acpSessionId: session.acpSessionId,
          forkFrom: this.#deps.store.forkOf(sessionId),
          systemPrompt,
          tools: live.readOnly ? READ_TOOLS : undefined,
          ownServersOnly: live.readOnly,
          mcpServers: access?.mcpServers,
          allowedTools: access?.allowedTools,
          mode,
          model,
          effort,
          askTool: (title, rawInput) => this.#deps.askTool?.(title, rawInput, caller) ?? null,
          saveImage: (image) => this.#deps.saveImage?.(session.worktreeId, image) ?? null,
          processes: this.#deps.processes,
          replay: session.acpSessionId != null && this.#deps.store.events(sessionId).length === 0,
          onEvent: (event) => this.#onEvent(sessionId, event),
          onClosed: (error) => {
            live.driver = null
            this.#unshare(sessionId, live)
            this.#withdraw(sessionId, live)
            live.pending.clear()
            this.#revoke(live)
            if (error) this.#fail(sessionId, error)
            this.#recompute(sessionId)
          },
        })
        if (live.stopped) {
          await driver.stop()
          throw new Error(STOPPED)
        }
      } catch (error) {
        this.#revoke(live)
        throw error
      }
      live.claude = { working: false, taskIds: new Set(), crons: 0 }
      live.driver = driver
      if (driver.acpSessionId !== session.acpSessionId) {
        // A new Claude session's running cost starts from nothing.
        this.#deps.store.setCostSeen(sessionId, 0)
        this.#publishSession(this.#deps.store.update(sessionId, { acpSessionId: driver.acpSessionId }))
      }
      this.#eviction.idleLater(sessionId)
      this.#eviction.trim(sessionId)
      return driver
    })()
    live.starting
      .catch((error) => {
        if (!live.turn && !live.stopped) this.#fail(sessionId, error)
      })
      .finally(() => {
        live.starting = null
      })
    return live.starting
  }

  async #stop(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId)
    if (!live) return
    live.stopped = true
    this.#eviction.forget(sessionId)
    const driver = live.driver ?? (await live.starting?.catch(() => null))
    await live.releasing
    live.driver = null
    this.#withdraw(sessionId, live)
    live.pending.clear()
    this.#setQueue(sessionId, live, [])
    live.turn = false
    await driver?.stop()
    this.#unshare(sessionId, live)
    this.#revoke(live)
    this.#live.delete(sessionId)
  }

  /** Nothing the driver is doing or waiting on: not shared, no turn, no prompt queued and no request or card open. */
  #idle(live: Live | undefined): boolean {
    if (live?.driver == null || live.stopped || live.remote || live.turn || live.queue.length || live.pending.size || live.asks.size) return false
    return !live.claude.working && !live.claude.taskIds.size && !live.claude.crons
  }

  /**
   * Stops an idle session's driver and leaves the session as it was, so the next turn resumes it through
   * its ACP session id as it would after a restart.
   */
  async #release(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId)
    const driver = live?.driver
    if (!live || !driver || !this.#idle(live)) return
    this.#eviction.cancel(sessionId)
    live.driver = null
    live.releasing = (async () => {
      await driver.stop()
      this.#revoke(live)
    })().finally(() => {
      live.releasing = null
    })
    await live.releasing
  }

  /** Puts off stopping the driver while Claude has work of its own, and starts the idle clock again once it has none. */
  #claudeChanged(sessionId: string, live: Live): void {
    if (live.driver) this.#eviction.idleLater(sessionId)
  }

  #revoke(live: Live): void {
    live.access?.revoke()
    live.access = null
  }

  #fail(sessionId: string, error: unknown): void {
    const live = this.#liveFor(sessionId)
    live.error = true
    this.#write(sessionId, { type: 'error', code: error instanceof HarnessUnavailable ? 'harness_unavailable' : 'agent_failed', message: errorText(error) })
    this.#recompute(sessionId)
  }

  #onEvent(sessionId: string, event: AgentEvent): void {
    const live = this.#liveFor(sessionId)
    switch (event.type) {
      case 'session_title': {
        const session = this.#deps.store.claudeTitle(sessionId, event.title)
        if (session) this.#publishSession(session)
        return
      }
      case 'permission_mode':
        this.#publishSession(this.#deps.store.setMode(sessionId, event.mode, event.available))
        return
      case 'remote_state': {
        live.bridge = event.state
        const remote = live.remote ? this.#session(sessionId).remote : undefined
        if (remote && remote.state !== event.state) this.#publishSession(this.#deps.store.setRemote(sessionId, { ...remote, state: event.state }))
        return
      }
      case 'claude_working':
        live.claude.working = event.working
        this.#claudeChanged(sessionId, live)
        return
      case 'background_task':
        if (event.running) live.claude.taskIds.add(event.taskId)
        else live.claude.taskIds.delete(event.taskId)
        this.#claudeChanged(sessionId, live)
        return
      case 'waiting_on':
        live.claude.taskIds = new Set(event.taskIds)
        live.claude.crons = event.crons
        this.#claudeChanged(sessionId, live)
        return
      case 'session_config':
        this.#publishSession(this.#deps.store.setConfig(sessionId, {
          model: event.model, models: event.models, effort: event.effort, efforts: event.efforts.length ? event.efforts : null,
        }))
        return
      case 'usage':
        if (event.usage.contextSize) this.#deps.store.setContextWindow(sessionId, event.usage.contextUsed ?? 0, event.usage.contextSize)
        if (event.usage.cost?.currency === 'USD') this.#spendCost(sessionId, live, event.usage.cost.amount)
        this.#usageChanged(sessionId)
        return
      case 'commands':
        this.#deps.store.setCommands(sessionId, event.commands)
        this.#deps.events.publish('agents:commands', { sessionId, commands: event.commands })
        return
      case 'plan_limit':
        this.#deps.limits.record(event.limit)
        return
      case 'turn_completed':
        return
      case 'user_message':
      case 'assistant_message':
      case 'reasoning': {
        const key = event.messageId ?? ''
        if (event.append && live.message && live.message.type === event.type && live.message.messageId === key) {
          const record = this.#deps.store.event(sessionId, live.message.seq)!
          const previous = record.event as typeof event
          this.#rewrite({ ...record, event: { ...previous, text: previous.text + event.text } })
        } else {
          const record = this.#write(sessionId, event)
          live.message = { type: event.type, messageId: key, seq: record.seq }
        }
        return
      }
      case 'tool': {
        live.message = null
        const known = live.tools.get(event.tool.id)
        const named = {
          ...event.tool,
          title: event.tool.title || (known?.title ?? ''),
          input: event.tool.input ?? known?.input,
          status: event.tool.status ?? known?.status,
          output: event.tool.output ?? known?.output,
        }
        const tool = this.#deps.labelTool?.(named) ?? named
        const { title, input, status, output } = named
        if (known) {
          const record = this.#deps.store.event(sessionId, known.seq)!
          const previous = (record.event as { tool: AgentToolCall }).tool
          this.#rewrite({ ...record, event: { type: 'tool', tool: { ...previous, ...defined(tool) } } })
          Object.assign(known, { title, input, status, output })
        } else {
          live.tools.set(tool.id, { seq: this.#write(sessionId, { type: 'tool', tool }).seq, title, input, status, output })
        }
        return
      }
      case 'file_change': {
        const key = `${event.changeId}:${event.path}`
        const seq = live.changes.get(key)
        if (seq != null) this.#rewrite({ ...this.#deps.store.event(sessionId, seq)!, event })
        else live.changes.set(key, this.#write(sessionId, event).seq)
        return
      }
      case 'plan': {
        if (live.planSeq != null) this.#rewrite({ ...this.#deps.store.event(sessionId, live.planSeq)!, event })
        else live.planSeq = this.#write(sessionId, event).seq
        return
      }
      case 'request': {
        live.message = null
        live.pending.set(event.requestId, this.#write(sessionId, event).seq)
        this.#recompute(sessionId)
        return
      }
      case 'request_resolved': {
        const seq = live.pending.get(event.requestId)
        live.pending.delete(event.requestId)
        if (seq != null) {
          const record = this.#deps.store.event(sessionId, seq)!
          this.#rewrite({ ...record, event: { ...(record.event as AgentEvent & { type: 'request' }), resolution: event.resolution } })
        }
        this.#recompute(sessionId)
        return
      }
      default:
        live.message = null
        this.#write(sessionId, event)
    }
  }

  #write(sessionId: string, event: AgentEvent): AgentEventRecord {
    const record = this.#deps.store.append(sessionId, event)
    this.#deps.events.publish('agents:event', record)
    this.#observers.get(sessionId)?.(record)
    return record
  }

  #rewrite(record: AgentEventRecord): void {
    this.#deps.store.rewrite(record)
    this.#deps.events.publish('agents:event', record)
    this.#observers.get(record.sessionId)?.(record)
  }

  #recompute(sessionId: string): void {
    const live = this.#live.get(sessionId)
    const state: SessionState = !live
      ? 'idle'
      : live.pending.size
        ? 'needs_input'
        : live.turn
          ? 'running'
          : live.error
            ? 'error'
            : 'idle'
    const session = this.#deps.store.get(sessionId)
    if (!session || session.state === state) return
    // A turn ending, whether it finished or failed, leaves something to read. A workflow step's run reports on it instead.
    const ended = (session.state === 'running' || session.state === 'needs_input') && (state === 'idle' || state === 'error')
    if (ended && startedByPerson(session)) this.#deps.store.setUnread(sessionId, true)
    this.#publishSession(this.#deps.store.update(sessionId, { state }))
  }

  /** Publishes the session as it is now, which is as current as a pending usage republish would be. */
  #publishSession(session: Session): void {
    const shown = this.#usageShown.get(session.id)
    if (shown) shown.changed = false
    this.#deps.events.publish('agents:session', session)
  }
}
