// A scriptable ACP agent for tests. Each prompt's text picks a behaviour, so tests drive the real
// client, driver and runtime end to end without the Claude CLI.
//
//   echo <text>      streams <text> back in two chunks
//   tool             a read call that completes, then an edit with a diff
//   plan             a three-step plan
//   permission       asks for permission, then says what was chosen
//   question         asks a form question, then says the answer
//   wait             runs until cancelled
//   steer            a tool call that runs until a prompt is sent into the turn, which then carries the turn on
//   fail             the turn fails with an error
//   doomed           asks for permission, then the turn fails whatever the answer
//   die              asks for permission, then the process exits mid-turn whatever the answer
//   title <text>     sets the session title
//   crash            the process closes its output mid-turn, then exits a moment later, the way a dying agent does.
//                    The commands announcement goes out after the output has closed, as it can for a session that
//                    crashes straight after starting, and must not change how the process exits
//   history          says how many prompts this session has seen (survives a restart via FAKE_AGENT_STATE)
//   mode             says which permission mode the session is in
//   switch <mode>    moves the session to another permission mode itself, the way Claude leaves plan mode
//   model            says which model and effort the session runs with
//   switchmodel <id> moves the session to another model itself and reports its settings, the way `/model` does
//   json <value>     ends its reply with <value> in a fenced json block
//   nojson           replies without a json block, and still has none when told to carry on
//   slowjson <value> replies without a json block, then gives <value> in one when told to carry on
//   refuse           declines the request
//   screenshot <b64> another MCP server's tool, as Playwright's screenshot is, completes with the PNG <b64> as an image
//   costs <n>        reports the session's running cost <n> times in the turn, a cent and a thousand tokens of context more each time
//   mcp:<tool> <json> calls <tool> on the session's `gouda` MCP server with <json> as its input, as a real MCP
//                    client over HTTP with the token it was given, naming the call's id as Claude Code does, and
//                    reports the call as a tool row the way Claude's adapter does, with the result's text and images as its content. A tool the session's
//                    `allowedTools` leaves out asks permission first, and "Always Allow" lets it through unasked for
//                    the rest of the session. In the `bypassPermissions` and `auto` modes every tool runs unasked, and in
//                    `dontAsk` one left out is declined unasked
//
// Each session offers the permission modes Claude's adapter does, and starts in FAKE_AGENT_MODE, standing in for
// the user's Claude settings, or `default`. A loaded session starts in it again, as it does in a new Claude process.
// FAKE_AGENT_NO_AUTO leaves out `auto`, as a model without it does. Each `session/set_mode` is appended to
// modes.jsonl in FAKE_AGENT_STATE.
//
// Each session's settings also offer models and effort levels, the way Claude's adapter's do: `default` and `opus`
// have effort levels, and `haiku` has none and leaves out `auto`, so moving to it puts an `auto` session in `default`.
// A session starts on FAKE_AGENT_MODEL, or `default`, at the `default` effort, a loaded one too. Each
// `session/set_config_option` is appended to config.jsonl in FAKE_AGENT_STATE.
//
// FAKE_AGENT_PERMISSIONS=ask asks before every one of Gouda's tools, `allowedTools` or not, whatever the mode.
//
// Only the first line of an echo or json argument counts, so material sent after the prompt doesn't come back.
// A prompt starting "Your turn ended" is a caller telling Claude to carry on.
//
// `session/fork` branches a session this agent or an earlier one started, carrying over how many prompts it has seen,
// and says nothing, as Claude's adapter does. FAKE_AGENT_NO_FORK leaves forking out of the agent's capabilities, and
// FAKE_AGENT_LAZY_FORK keeps a fork only in its own process until it is prompted, so another process can't load it.
//
// Session ids starting `ext-` stand for sessions started outside Gouda: loading one replays a short
// history, the way Claude Code replays a resumed session.
//
// Each new or loaded session's `_meta` and `mcpServers` are appended to starts.jsonl in FAKE_AGENT_STATE,
// its id and the agent's pid to processes.jsonl, and each prompt's text to prompts.jsonl, with its other blocks
// summed up: an image's type and size in bytes, a link's uri, an embedded resource's uri and text.
//
// FAKE_AGENT_USAGE, as JSON `{input, output, cachedRead?, cachedWrite?, cost}`, is what each turn that ends
// spends. The tokens come back with the turn, and the cost as a usage update holding the session's running
// total, the way Claude's adapter reports it. A loaded session's total carries on, as a resumed one's does.
// FAKE_AGENT_GRANDCHILD names a file the agent writes the pid of a child of its own to, a `sleep` standing in for
// the claude CLI and its MCP servers, which ignores the agent's stdin closing.
//
// FAKE_AGENT_STUBBORN=1 makes the agent ignore its stdin closing and SIGTERM, staying up until SIGKILL.
//
// `_gouda/remote_control`, the request Gouda's patch adds to Claude's adapter, shares a session to a made-up claude.ai
// address and reports Remote Control's connection `ready`, then `connected`, as raw SDK messages, the way Claude does.
// Each call is appended to remote.jsonl in FAKE_AGENT_STATE. FAKE_AGENT_REMOTE=missing leaves the request out, as an
// unpatched adapter does, and FAKE_AGENT_REMOTE=fail fails it, as Claude does for an account without Remote Control.
// `bridge <state>` reports the connection in <state>.
//
// FAKE_AGENT_LATE_COST adds that much more to the running total in a usage update a moment after each such
// turn's response, the way a background task Claude left running reports its cost once the turn has ended.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const stateDir = process.env.FAKE_AGENT_STATE
const statePath = stateDir ? join(stateDir, 'fake-agent.json') : null
const load = (): Record<string, number> => (statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {})
// Other processes' sessions are kept, so one started elsewhere can still be loaded or forked.
const save = (sessions: Record<string, number>) => statePath && writeFileSync(statePath, JSON.stringify({ ...load(), ...sessions }))
const recordStart = (method: 'new' | 'load' | 'fork', params: acp.NewSessionRequest | acp.LoadSessionRequest | acp.ForkSessionRequest) =>
  stateDir && appendFileSync(join(stateDir, 'starts.jsonl'), `${JSON.stringify({ method, meta: params._meta ?? null, mcpServers: params.mcpServers })}\n`)
const recordProcess = (sessionId: string) =>
  stateDir && appendFileSync(join(stateDir, 'processes.jsonl'), `${JSON.stringify({ sessionId, pid: process.pid })}\n`)
const blockSummary = (block: acp.ContentBlock) => {
  if (block.type === 'image') return { type: 'image', mimeType: block.mimeType, bytes: Buffer.from(block.data, 'base64').length }
  if (block.type === 'resource_link') return { type: 'resource_link', uri: block.uri, name: block.name }
  if (block.type === 'resource') return { type: 'resource', uri: block.resource.uri, text: 'text' in block.resource ? block.resource.text : null }
  return { type: block.type }
}
const recordPrompt = (sessionId: string, text: string, blocks: acp.ContentBlock[]) => {
  const others = blocks.filter((b) => b.type !== 'text').map(blockSummary)
  if (stateDir) appendFileSync(join(stateDir, 'prompts.jsonl'), `${JSON.stringify({ sessionId, text, ...(others.length ? { blocks: others } : {}) })}\n`)
}
const recordMode = (sessionId: string, modeId: string) =>
  stateDir && appendFileSync(join(stateDir, 'modes.jsonl'), `${JSON.stringify({ sessionId, modeId })}\n`)

const recordRemote = (params: Record<string, unknown>) =>
  stateDir && appendFileSync(join(stateDir, 'remote.jsonl'), `${JSON.stringify(params)}\n`)

const recordConfig = (sessionId: string, configId: string, value: string) =>
  stateDir && appendFileSync(join(stateDir, 'config.jsonl'), `${JSON.stringify({ sessionId, configId, value })}\n`)

const MODES: acp.SessionMode[] = [
  ...(process.env.FAKE_AGENT_NO_AUTO === '1' ? [] : [{ id: 'auto', name: 'Auto', description: 'Use a model classifier to approve/deny permission prompts' }]),
  { id: 'default', name: 'Default', description: 'Standard behavior, prompts for dangerous operations' },
  { id: 'acceptEdits', name: 'Accept Edits', description: 'Auto-accept file edit operations' },
  { id: 'plan', name: 'Plan Mode', description: 'Planning mode, no actual tool execution' },
  { id: 'dontAsk', name: "Don't Ask", description: "Don't prompt for permissions, deny if not pre-approved" },
  { id: 'bypassPermissions', name: 'Bypass Permissions', description: 'Bypass all permission checks' },
]
const startMode = process.env.FAKE_AGENT_MODE ?? 'default'

const MODELS: acp.SessionConfigSelectOption[] = [
  { value: 'default', name: 'Default (recommended)', description: 'Opus · Best for everyday tasks' },
  { value: 'opus', name: 'Opus', description: 'For complex work' },
  { value: 'haiku', name: 'Haiku', description: 'Fastest for quick answers' },
]
const EFFORTS: acp.SessionConfigSelectOption[] = ['default', 'low', 'medium', 'high', 'max'].map((value) => ({ value, name: value[0]!.toUpperCase() + value.slice(1) }))
const startModel = process.env.FAKE_AGENT_MODEL ?? 'default'
const hasEffort = (model: string) => model !== 'haiku'

type TurnSpend = { input: number; output: number; cachedRead?: number; cachedWrite?: number; cost: number }
const spend: TurnSpend | null = process.env.FAKE_AGENT_USAGE ? JSON.parse(process.env.FAKE_AGENT_USAGE) : null
const lateCost = Number(process.env.FAKE_AGENT_LATE_COST ?? 0)
const permissions = process.env.FAKE_AGENT_PERMISSIONS
const costsPath = stateDir ? join(stateDir, 'costs.json') : null
const loadCosts = (): Record<string, number> => (costsPath && existsSync(costsPath) ? JSON.parse(readFileSync(costsPath, 'utf8')) : {})
const saveCosts = (costs: Record<string, number>) => costsPath && writeFileSync(costsPath, JSON.stringify(costs))

class FakeAgent implements acp.Agent {
  readonly #conn: acp.AgentSideConnection
  readonly #sessions = load()
  readonly #turns = new Map<string, AbortController>()
  /** Prompts sent while a turn was under way, which carry it on once it reaches its next step. */
  readonly #joined = new Map<string, Array<{ params: acp.PromptRequest; resolve(response: acp.PromptResponse): void }>>()
  /** What a `slowjson` session gives when told to carry on. */
  readonly #later = new Map<string, string>()
  readonly #mcpServers = new Map<string, acp.McpServer[]>()
  /** The tools each session may call without asking, wildcards included. */
  readonly #allowed = new Map<string, string[]>()
  /** Each session's running cost in this process. */
  readonly #costs = new Map<string, number>()
  /** Each session's permission mode. */
  readonly #modes = new Map<string, string>()
  /** Each session's model and effort. */
  readonly #config = new Map<string, { model: string; effort: string }>()

  constructor(conn: acp.AgentSideConnection) {
    this.#conn = conn
  }

  async initialize(): Promise<acp.InitializeResponse> {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: process.env.FAKE_AGENT_NO_LOAD !== '1', sessionCapabilities: process.env.FAKE_AGENT_NO_FORK === '1' ? {} : { fork: {} } },
    }
  }

  async authenticate(): Promise<acp.AuthenticateResponse> {
    return {}
  }

  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method !== '_gouda/remote_control' || process.env.FAKE_AGENT_REMOTE === 'missing') throw acp.RequestError.methodNotFound(method)
    recordRemote(params)
    if (process.env.FAKE_AGENT_REMOTE === 'fail') throw acp.RequestError.internalError(undefined, 'Remote Control needs a claude.ai subscription.')
    const sessionId = params.sessionId as string
    if (params.enabled !== true) return { remoteControl: null }
    setTimeout(() => void this.#bridge(sessionId, 'ready').then(() => this.#bridge(sessionId, 'connected')), 20)
    return { remoteControl: { session_url: `https://claude.ai/code/session_${sessionId}`, bridge_session_id: `cse_${sessionId}` } }
  }

  #bridge(sessionId: string, state: string): Promise<void> {
    return this.#system(sessionId, { subtype: 'bridge_state', state })
  }

  #system(sessionId: string, message: Record<string, unknown>): Promise<void> {
    return this.#conn.extNotification('_claude/sdkMessage', { sessionId, message: { type: 'system', ...message } }).catch(() => undefined)
  }

  /** What Claude's Stop hook reports as the turn ends: background tasks still going, and wakeups or crons set. */
  #waiting(sessionId: string, tasks: string[], crons: number): Promise<void> {
    return this.#conn.extNotification('_gouda/waiting', { sessionId, tasks, crons }).catch(() => undefined)
  }

  async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    recordStart('new', params)
    const sessionId = `fake-${Math.random().toString(16).slice(2)}`
    recordProcess(sessionId)
    this.#mcpServers.set(sessionId, params.mcpServers)
    this.#allow(sessionId, params)
    this.#sessions[sessionId] = 0
    save(this.#sessions)
    await this.#say(sessionId, `cwd=${params.cwd}`, 'boot')
    this.#announceCommands(sessionId)
    return { sessionId, ...this.#startSettings(sessionId) }
  }

  async loadSession(params: acp.LoadSessionRequest): Promise<acp.LoadSessionResponse> {
    const { sessionId } = params
    recordStart('load', params)
    recordProcess(sessionId)
    this.#mcpServers.set(sessionId, params.mcpServers)
    this.#allow(sessionId, params)
    if (sessionId.startsWith('ext-')) {
      const update = (u: acp.SessionNotification['update']) => this.#conn.sessionUpdate({ sessionId, update: u })
      await update({ sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'Fix the ' } })
      await update({ sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'header' } })
      await update({ sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: 'Done, ' } })
      await update({ sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: 'it was CSS.' } })
      await update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read header.css', kind: 'read', status: 'completed' })
      this.#sessions[sessionId] ??= 1
      return this.#startSettings(sessionId)
    }
    if (!(sessionId in this.#sessions)) throw acp.RequestError.resourceNotFound(sessionId)
    const carried = loadCosts()[sessionId]
    if (carried != null) this.#costs.set(sessionId, carried)
    return this.#startSettings(sessionId)
  }

  async unstable_forkSession(params: acp.ForkSessionRequest): Promise<acp.ForkSessionResponse> {
    recordStart('fork', params)
    const seen = { ...load(), ...this.#sessions }[params.sessionId]
    if (seen == null) throw acp.RequestError.resourceNotFound(params.sessionId)
    const sessionId = `fake-${Math.random().toString(16).slice(2)}`
    recordProcess(sessionId)
    this.#mcpServers.set(sessionId, params.mcpServers ?? [])
    this.#allow(sessionId, params)
    this.#sessions[sessionId] = seen
    if (process.env.FAKE_AGENT_LAZY_FORK !== '1') save(this.#sessions)
    this.#announceCommands(sessionId)
    return { sessionId, ...this.#startSettings(sessionId) }
  }

  async setSessionMode(params: acp.SetSessionModeRequest): Promise<acp.SetSessionModeResponse> {
    if (!this.#availableModes(params.sessionId).some((mode) => mode.id === params.modeId)) throw acp.RequestError.invalidParams(params.modeId)
    this.#modes.set(params.sessionId, params.modeId)
    recordMode(params.sessionId, params.modeId)
    return {}
  }

  async setSessionConfigOption(params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
    const { sessionId, configId } = params
    const value = String(params.value)
    const config = this.#config.get(sessionId)!
    if (configId === 'model' && MODELS.some((m) => m.value === value)) await this.#moveTo(sessionId, value)
    else if (configId === 'effort' && hasEffort(config.model) && EFFORTS.some((e) => e.value === value)) config.effort = value
    else throw acp.RequestError.invalidParams({ configId, value })
    recordConfig(sessionId, configId, value)
    return { configOptions: this.#configOptions(sessionId) }
  }

  /** Puts the session on another model, leaving a mode or effort the model doesn't have, as Claude's adapter does. */
  async #moveTo(sessionId: string, model: string): Promise<void> {
    const config = this.#config.get(sessionId)!
    config.model = model
    if (!hasEffort(model)) config.effort = 'default'
    if (!this.#availableModes(sessionId).some((mode) => mode.id === this.#modes.get(sessionId))) {
      this.#modes.set(sessionId, 'default')
      await this.#update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: 'default' })
    }
  }

  #availableModes(sessionId: string): acp.SessionMode[] {
    return this.#config.get(sessionId)?.model === 'haiku' ? MODES.filter((mode) => mode.id !== 'auto') : MODES
  }

  #startSettings(sessionId: string): { modes: acp.SessionModeState; configOptions: acp.SessionConfigOption[] } {
    this.#config.set(sessionId, { model: MODELS.some((m) => m.value === startModel) ? startModel : 'default', effort: 'default' })
    const availableModes = this.#availableModes(sessionId)
    const currentModeId = availableModes.some((mode) => mode.id === startMode) ? startMode : 'default'
    this.#modes.set(sessionId, currentModeId)
    return { modes: { currentModeId, availableModes }, configOptions: this.#configOptions(sessionId) }
  }

  #configOptions(sessionId: string): acp.SessionConfigOption[] {
    const { model, effort } = this.#config.get(sessionId)!
    return [
      {
        id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: this.#modes.get(sessionId)!,
        options: this.#availableModes(sessionId).map((mode) => ({ value: mode.id, name: mode.name, description: mode.description })),
      },
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: MODELS },
      ...(hasEffort(model) ? [{ id: 'effort', name: 'Effort', category: 'thought_level', type: 'select' as const, currentValue: effort, options: EFFORTS }] : []),
    ]
  }

  async cancel(params: acp.CancelNotification): Promise<void> {
    this.#turns.get(params.sessionId)?.abort()
  }

  async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const { sessionId } = params
    if (this.#turns.has(sessionId)) {
      return new Promise((resolve) => this.#joined.set(sessionId, [...(this.#joined.get(sessionId) ?? []), { params, resolve }]))
    }
    const response = await this.#turn(params)
    this.#carryOn(sessionId, response)
    if (!spend || response.stopReason === 'cancelled') return response
    const cost = (this.#costs.get(sessionId) ?? 0) + spend.cost
    this.#costs.set(sessionId, cost)
    saveCosts({ ...loadCosts(), [sessionId]: cost })
    await this.#update(sessionId, { sessionUpdate: 'usage_update', used: 1000, size: 200_000, cost: { amount: cost, currency: 'USD' } })
    if (lateCost) setTimeout(() => void this.#spendLate(sessionId), 30)
    const cachedReadTokens = spend.cachedRead ?? 0
    const cachedWriteTokens = spend.cachedWrite ?? 0
    return {
      ...response,
      usage: {
        inputTokens: spend.input, outputTokens: spend.output, cachedReadTokens, cachedWriteTokens,
        totalTokens: spend.input + spend.output + cachedReadTokens + cachedWriteTokens,
      },
    }
  }

  /**
   * Once a turn has settled, the first prompt sent into it carries it on, as Claude reads one at its next step, a
   * moment after the turn's own prompt has answered. An interrupted turn takes them all with it.
   */
  #carryOn(sessionId: string, response: acp.PromptResponse): void {
    const [next, ...rest] = this.#joined.get(sessionId) ?? []
    if (!next) return
    if (response.stopReason === 'cancelled') {
      this.#joined.delete(sessionId)
      for (const each of [next, ...rest]) each.resolve({ stopReason: 'cancelled' })
      return
    }
    this.#joined.set(sessionId, rest)
    setTimeout(() => void this.prompt(next.params).then(next.resolve), 20)
  }

  async #spendLate(sessionId: string): Promise<void> {
    const cost = (this.#costs.get(sessionId) ?? 0) + lateCost
    this.#costs.set(sessionId, cost)
    saveCosts({ ...loadCosts(), [sessionId]: cost })
    await this.#update(sessionId, { sessionUpdate: 'usage_update', used: 1000, size: 200_000, cost: { amount: cost, currency: 'USD' } })
  }

  async #turn(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const { sessionId } = params
    const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('').trim()
    recordPrompt(sessionId, text, params.prompt)
    this.#sessions[sessionId] = (this.#sessions[sessionId] ?? 0) + 1
    save(this.#sessions)
    const turn = new AbortController()
    this.#turns.set(sessionId, turn)
    try {
      const command = text.split(/\s/, 1)[0]!
      const arg = text.slice(command.length + 1)
      const rest = arg.split(' ')
      const value = arg.split('\n', 1)[0]!
      if (command.startsWith('mcp:')) {
        await this.#callGouda(sessionId, command.slice(4), value)
        return { stopReason: 'end_turn' }
      }
      if (text.startsWith('Your turn ended')) {
        const later = this.#later.get(sessionId)
        this.#later.delete(sessionId)
        await this.#say(sessionId, later ? fenced(later) : 'Nothing to show yet.', 'm5')
        return { stopReason: 'end_turn' }
      }
      switch (command) {
        case 'screenshot': {
          const toolCallId = 'shot-1'
          await this.#update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'mcp__playwright__browser_take_screenshot', kind: 'other', status: 'pending', rawInput: {} })
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'Took the screenshot.' } }, { type: 'content', content: { type: 'image', data: value, mimeType: 'image/png' } }],
          })
          break
        }
        case 'echo': {
          const mid = Math.ceil(value.length / 2)
          await this.#say(sessionId, value.slice(0, mid), 'm1')
          await this.#say(sessionId, value.slice(mid), 'm1')
          break
        }
        case 'costs':
          for (let i = 1; i <= Number(value); i++) {
            const cost = (this.#costs.get(sessionId) ?? 0) + 0.01
            this.#costs.set(sessionId, cost)
            await this.#update(sessionId, { sessionUpdate: 'usage_update', used: 1000 * i, size: 200_000, cost: { amount: cost, currency: 'USD' } })
          }
          break
        case 'tool':
          await this.#update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read README.md', kind: 'read', status: 'pending', rawInput: { path: 'README.md' } })
          await this.#update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '# hello' } }] })
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Edit src/a.ts', kind: 'edit', status: 'completed',
            content: [{ type: 'diff', path: 'src/a.ts', oldText: 'one\ntwo\n', newText: 'one\n2\nthree\n' }],
          })
          break
        case 'files':
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call', toolCallId: 'f1', title: 'Read /tmp/q.sql (3 - 5)', kind: 'read', status: 'completed',
            rawInput: { file_path: '/tmp/q.sql', offset: 3, limit: 3 }, locations: [{ path: '/tmp/q.sql', line: 3 }],
          })
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call', toolCallId: 'f2', title: 'Edit src/a.ts', kind: 'edit', status: 'pending',
            rawInput: { file_path: '/repo/src/a.ts', old_string: 'one', new_string: '1' }, locations: [{ path: '/repo/src/a.ts' }],
          })
          await this.#update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'f2', locations: [{ path: '/repo/src/a.ts', line: 7 }] })
          await this.#update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'f2', status: 'completed' })
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call', toolCallId: 'f3', title: 'Edit nb.ipynb', kind: 'edit', status: 'completed', rawInput: { notebook_path: '/repo/nb.ipynb' },
          })
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call', toolCallId: 'f4', title: 'cat /tmp/q.sql', kind: 'execute', status: 'completed', rawInput: { command: 'cat /tmp/q.sql' },
          })
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call', toolCallId: 'f5', title: 'grep todo', kind: 'search', status: 'completed', rawInput: { pattern: 'todo', path: '/repo/src' },
          })
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call', toolCallId: 'f6', title: 'Find `/repo/src` `*.ts`', kind: 'search', status: 'completed',
            rawInput: { pattern: '*.ts', path: '/repo/src' }, locations: [{ path: '/repo/src' }],
          })
          await this.#update(sessionId, {
            sessionUpdate: 'tool_call', toolCallId: 'f7', title: 'Fetch', kind: 'fetch', status: 'completed', rawInput: { url: 'https://example.com/a.ts' },
          })
          break
        case 'plan':
          await this.#update(sessionId, {
            sessionUpdate: 'plan',
            entries: [
              { content: 'Read', status: 'completed', priority: 'medium' },
              { content: 'Write', status: 'in_progress', priority: 'medium' },
              { content: 'Test', status: 'pending', priority: 'medium' },
            ],
          })
          break
        case 'permission': {
          await this.#update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'p1', title: 'Run rm -rf build', kind: 'execute', status: 'pending' })
          const res = await this.#conn.requestPermission({
            sessionId,
            toolCall: { toolCallId: 'p1', title: 'Run rm -rf build', kind: 'execute' },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
            ],
          })
          await this.#say(sessionId, res.outcome.outcome === 'selected' ? `chose ${res.outcome.optionId}` : 'cancelled', 'm2')
          break
        }
        case 'question': {
          const res = await this.#conn.createElicitation({
            sessionId,
            mode: 'form',
            message: 'Validate when?',
            requestedSchema: { type: 'object', properties: { when: { type: 'string', title: 'When', enum: ['blur', 'submit'] } } },
          } as acp.CreateElicitationRequest)
          await this.#say(sessionId, res.action === 'accept' ? `answer ${JSON.stringify(res.content)}` : res.action, 'm3')
          break
        }
        case 'wait':
          await new Promise<void>((resolve) => turn.signal.addEventListener('abort', () => resolve()))
          return { stopReason: 'cancelled' }
        case 'steer': {
          await this.#update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 's1', title: 'Run sleep 600', kind: 'execute', status: 'pending' })
          await new Promise<void>((resolve) => {
            const look = setInterval(() => {
              if (!this.#joined.get(sessionId)?.length && !turn.signal.aborted) return
              clearInterval(look)
              resolve()
            }, 5)
          })
          if (turn.signal.aborted) return { stopReason: 'cancelled' }
          await this.#update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'completed' })
          break
        }
        case 'fail':
          throw new Error('fake failure')
        case 'doomed':
          await this.#conn.requestPermission({
            sessionId,
            toolCall: { toolCallId: 'd1', title: 'Run make', kind: 'execute' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          })
          throw new Error('fake failure')
        case 'die':
          await this.#conn.requestPermission({
            sessionId,
            toolCall: { toolCallId: 'x1', title: 'Run make', kind: 'execute' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          })
          process.exit(3)
        case 'title':
          await this.#update(sessionId, { sessionUpdate: 'session_info_update', title: arg })
          break
        case 'bridge':
          await this.#bridge(sessionId, arg)
          break
        case 'background': {
          const [taskId, settleMs] = rest
          await this.#system(sessionId, { subtype: 'task_started', task_id: taskId, description: 'sleep' })
          await this.#waiting(sessionId, [taskId!], 0)
          setTimeout(() => void this.#system(sessionId, { subtype: 'task_notification', task_id: taskId, status: 'completed', summary: 'done' }), Number(settleMs))
          break
        }
        case 'wakeup':
          await this.#waiting(sessionId, [], 1)
          break
        case 'own-turn':
          setTimeout(() => void this.#system(sessionId, { subtype: 'session_state_changed', state: 'running' }), 20)
          setTimeout(() => void this.#system(sessionId, { subtype: 'session_state_changed', state: 'idle' }), Number(arg))
          break
        case 'crash':
          process.stdout.end(() => {
            this.#announceCommands(sessionId)
            setTimeout(() => process.exit(3), 300)
          })
          await new Promise(() => undefined)
          break
        case 'limit': {
          const [status, utilization] = rest
          const rateLimit = { status, rateLimitType: 'five_hour', resetsAt: 1_900_000_000, ...(utilization ? { utilization: Number(utilization) } : {}) }
          await this.#update(sessionId, { sessionUpdate: 'usage_update', used: 1000, size: 200_000, _meta: { '_claude/rateLimit': rateLimit } } as acp.SessionNotification['update'])
          break
        }
        case 'json':
          await this.#say(sessionId, fenced(value), 'm5')
          break
        case 'nojson':
          await this.#say(sessionId, 'Still working on it.', 'm5')
          break
        case 'slowjson':
          this.#later.set(sessionId, value)
          await this.#say(sessionId, 'Still working on it.', 'm5')
          break
        case 'refuse':
          await this.#say(sessionId, 'I can’t help with that.', 'm5')
          return { stopReason: 'refusal' }
        case 'history':
          await this.#say(sessionId, `seen ${this.#sessions[sessionId]}`, 'm4')
          break
        case 'mode':
          await this.#say(sessionId, `mode ${this.#modes.get(sessionId)}`, 'm6')
          break
        case 'switch':
          this.#modes.set(sessionId, value)
          await this.#update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: value })
          break
        case 'model': {
          const { model, effort } = this.#config.get(sessionId)!
          await this.#say(sessionId, `model ${model} effort ${effort}`, 'm7')
          break
        }
        case 'switchmodel':
          await this.#moveTo(sessionId, value)
          await this.#update(sessionId, { sessionUpdate: 'config_option_update', configOptions: this.#configOptions(sessionId) })
          break
        default:
          await this.#say(sessionId, `unknown: ${text}`, 'm0')
      }
      return { stopReason: 'end_turn' }
    } finally {
      this.#turns.delete(sessionId)
    }
  }

  #allow(sessionId: string, params: acp.NewSessionRequest | acp.LoadSessionRequest | acp.ForkSessionRequest): void {
    const meta = params._meta as { claudeCode?: { options?: { allowedTools?: string[] } } } | undefined
    this.#allowed.set(sessionId, meta?.claudeCode?.options?.allowedTools ?? [])
  }

  #mayCall(sessionId: string, name: string): boolean {
    if (permissions === 'ask') return false
    const mode = this.#modes.get(sessionId)
    if (mode === 'bypassPermissions' || mode === 'auto') return true
    return (this.#allowed.get(sessionId) ?? []).some((rule) => (rule.endsWith('*') ? name.startsWith(rule.slice(0, -1)) : name === rule))
  }

  async #callGouda(sessionId: string, tool: string, input: string): Promise<void> {
    const toolCallId = `mcp-${Math.random().toString(16).slice(2)}`
    const args = input.trim() ? JSON.parse(input) : {}
    const name = `mcp__gouda__${tool}`
    await this.#update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: name, kind: 'other', status: 'pending', rawInput: args })
    const report = (status: 'completed' | 'failed', text: string, images: (acp.ImageContent & { type: 'image' })[] = []) =>
      this.#update(sessionId, {
        sessionUpdate: 'tool_call_update', toolCallId, status,
        content: [{ type: 'content', content: { type: 'text', text } }, ...images.map((image) => ({ type: 'content' as const, content: image }))],
      })
    const server = this.#mcpServers.get(sessionId)?.find((s) => s.name === 'gouda')
    if (!server || !('url' in server) || !('headers' in server)) return report('failed', 'No gouda MCP server.')
    if (!this.#mayCall(sessionId, name)) {
      if (this.#modes.get(sessionId) === 'dontAsk') return report('failed', 'Not allowed in this permission mode.')
      const res = await this.#conn.requestPermission({
        sessionId,
        toolCall: { toolCallId, title: name, kind: 'other', rawInput: args },
        options: [
          { optionId: 'allow_always', name: `Always Allow all ${name}`, kind: 'allow_always' },
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          { optionId: 'reject_always', name: `Always Reject ${name}`, kind: 'reject_always' },
        ],
      })
      const chosen = res.outcome.outcome === 'selected' ? res.outcome.optionId : null
      if (chosen === 'allow_always') this.#allowed.get(sessionId)?.push(name)
      if (chosen !== 'allow' && chosen !== 'allow_always') return report('failed', 'The user declined this tool call.')
    }
    const client = new Client({ name: 'fake-agent', version: '0.0.0' })
    const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]))
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }))
      const result = await client.callTool({ name: tool, arguments: args, _meta: { 'claudecode/toolUseId': toolCallId } })
      const content = result.content as { type: string; text?: string; data?: string; mimeType?: string }[]
      const text = content.flatMap((c) => (c.type === 'text' ? [c.text ?? ''] : [])).join('\n')
      const images = content.flatMap((c) => (c.type === 'image' ? [{ type: 'image' as const, data: c.data!, mimeType: c.mimeType! }] : []))
      await report(result.isError ? 'failed' : 'completed', text, images)
    } catch (error) {
      await report('failed', error instanceof Error ? error.message : String(error))
    } finally {
      await client.close().catch(() => undefined)
    }
  }

  // Nobody waits on the announcement, so a client that has gone away by the time it's sent must not
  // turn it into an unhandled rejection.
  #announceCommands(sessionId: string): void {
    setTimeout(() => void this.#update(sessionId, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'review', description: 'Review the current branch', input: { hint: '[base]' } },
        { name: 'tdd', description: 'Test-driven development', input: null },
      ],
    }).catch(() => undefined), 0)
  }

  #update(sessionId: string, update: acp.SessionNotification['update']): Promise<void> {
    return this.#conn.sessionUpdate({ sessionId, update })
  }

  #say(sessionId: string, text: string, messageId: string): Promise<void> {
    return this.#update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId } as acp.SessionNotification['update'])
  }
}

const fenced = (value: string) => `Here is the result.\n\n\`\`\`json\n${value}\n\`\`\``

if (process.env.FAKE_AGENT_GRANDCHILD) {
  const grandchild = spawn('sleep', ['600'], { stdio: 'ignore' })
  grandchild.unref()
  writeFileSync(process.env.FAKE_AGENT_GRANDCHILD, String(grandchild.pid))
}

if (process.env.FAKE_AGENT_STUBBORN === '1') {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1_000)
}

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>)
new acp.AgentSideConnection((conn) => new FakeAgent(conn), stream)
