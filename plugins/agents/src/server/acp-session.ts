// Adapted from acorn's startAcpSession (plugins/agents/src/server/drivers/acpSession.ts @ 4311a678e):
// one ACP child per Gouda session, with parked permission and form requests answered from the UI.
import type { Agent, Client, ContentBlock, CreateElicitationRequest, CreateElicitationResponse, McpServer, RequestPermissionResponse, SessionConfigOption, SessionModeState } from '@agentclientprotocol/sdk'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { permissionModeName } from '@gouda/protocol/domain.ts'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import { track, type ProcessRegistry } from '@gouda/server/processes.ts'
import type { AgentEvent } from '../contract/events.ts'
import type { AcpLaunch } from './harness.ts'
import { acpConfigModes, acpElicitationResponse, configChoices, normalizeAcpConfig, normalizeAcpElicitation, normalizeAcpModes, normalizeAcpPermission, normalizeAcpSettings, normalizeAcpUpdate, type AskTool, type SaveImage } from './normalizer.ts'

// "The session this row points at is gone": resource-not-found from session/load, or invalid params
// from an agent that never stored it. Either one falls back to a fresh session.
const ACP_RESOURCE_NOT_FOUND = -32002
const ACP_INVALID_PARAMS = -32602
const ACP_METHOD_NOT_FOUND = -32601
/** Gouda's request to Claude's ACP adapter, which its patch adds, turning Remote Control on or off for a session. */
const REMOTE_CONTROL = '_gouda/remote_control'
/** The raw messages the adapter passes on: Remote Control's connection state. */
const RAW_MESSAGES = ['bridge_state', 'session_state_changed', 'task_started', 'task_notification', 'task_updated'].map((subtype) => ({ type: 'system', subtype }))
const WAITING = '_gouda/waiting'
/** How a background task's `task_updated` reads once it has settled. */
const SETTLED = new Set(['completed', 'failed', 'killed'])

type RawMessage = { type?: unknown; subtype?: unknown; state?: unknown; task_id?: unknown; patch?: { status?: unknown } }

/** What one of Claude's raw SDK messages tells Gouda, if anything. */
function rawEvent(message: RawMessage): AgentEvent | null {
  const taskId = typeof message.task_id === 'string' ? message.task_id : null
  switch (message.subtype) {
    case 'bridge_state':
      return typeof message.state === 'string' ? { type: 'remote_state', state: message.state } : null
    case 'session_state_changed':
      return typeof message.state === 'string' ? { type: 'claude_working', working: message.state !== 'idle' } : null
    case 'task_started':
      return taskId ? { type: 'background_task', taskId, running: true } : null
    case 'task_notification':
      return taskId ? { type: 'background_task', taskId, running: false } : null
    case 'task_updated':
      return taskId && SETTLED.has(message.patch?.status as string) ? { type: 'background_task', taskId, running: false } : null
    default:
      return null
  }
}
const EXIT_GRACE_MS = 5000
// How long a stopping agent gets to leave on its stdin closing before its group is signalled.
const STDIN_GRACE_MS = 500

type PendingRequest = { resolve(resolution: unknown): void; drain(): void }

export type DriverOptions = {
  cwd: string
  env: NodeJS.ProcessEnv
  /** The agent's own session id from a previous run, to reload instead of starting fresh. */
  acpSessionId: string | null
  /** The agent's own id for a session to branch from, when there's no `acpSessionId` yet or Claude no longer has it. */
  forkFrom?: string | null
  /** Pass the reloaded session's history through as events, for a session new to Gouda. */
  replay?: boolean
  /** Appended to Claude's system prompt for the new or reloaded session. */
  systemPrompt?: string | null
  /** The built-in tools the session may use. Absent means Claude's usual set. */
  tools?: string[]
  mcpServers?: McpServer[]
  /** Leaves out the MCP servers in the user's Claude settings, so Claude has only `mcpServers`. */
  ownServersOnly?: boolean
  /** Tools Claude may use without asking, such as `mcp__gouda__*`. */
  allowedTools?: string[]
  /** The permission mode to run the session in, when Claude offers it. Absent keeps the one Claude starts it in. */
  mode?: string
  /** The model to run the session on, when Claude offers it. Absent keeps the one Claude starts it on. */
  model?: string
  /** The effort level to run the session at, when its model offers it. Absent keeps the one Claude starts it at. */
  effort?: string
  /** How a permission request for one of Gouda's own tools reads. */
  askTool?: AskTool
  /** Where a tool call's images go, so its event carries only their ids. Absent drops them. */
  saveImage?: SaveImage
  /** Tracks the agent's process group while it runs, so the service stops it when it closes. */
  processes?: ProcessRegistry
  onEvent(event: AgentEvent): void | Promise<void>
  /** The child went away without being asked to. */
  onClosed(error?: Error): void
}

/** The tokens a turn read afresh or wrote to the cache, read from the cache, and wrote. */
export type TurnTokens = { inputTokens: number; cacheReadTokens: number; outputTokens: number }

/** How a prompt's part of a turn ended, and the tokens it spent. */
export type TurnReply = { stopReason?: string; tokens?: TurnTokens }

export type DriverSession = {
  readonly acpSessionId: string
  readonly busy: boolean
  /** Sends a turn's text, after any blocks the files sent with it make. */
  sendTurn(text: string, blocks?: ContentBlock[]): Promise<TurnReply>
  /**
   * Sends a prompt into the turn under way, which Claude reads at its next step. The prompt before it then settles
   * with `end_turn`, and this one with how the turn carries on and ends.
   */
  interject(text: string, blocks?: ContentBlock[]): Promise<TurnReply>
  cancel(): Promise<void>
  resolveRequest(requestId: string, resolution: unknown): void
  setMode(modeId: string): Promise<void>
  /** Changes one of the session's settings, such as its model or effort, and reports what its settings are then. */
  setConfig(configId: 'model' | 'effort', value: string): Promise<void>
  /**
   * Shares the session to claude.ai through Remote Control, under `name`, and resolves with its address there, or
   * stops sharing it and resolves with null. Rejects with {@link RemoteControlUnsupported} when Claude's adapter can't.
   */
  remoteControl(enabled: boolean, name?: string): Promise<{ url: string } | null>
  stop(): Promise<void>
}

export class RemoteControlUnsupported extends Error {}

export async function startAcpSession(launch: AcpLaunch, options: DriverOptions): Promise<DriverSession> {
  const { ClientSideConnection, ndJsonStream, RequestError } = await import('@agentclientprotocol/sdk')
  const env = scrubbedEnv({ ...options.env, ...launch.env })
  // Its own process group, so stopping it reaches the claude CLI and the MCP servers it started too.
  const child = spawn(launch.file, launch.args, { cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  const group = track(options.processes, child.pid)
  let ended: Promise<void> | null = null
  const end = () => (ended ??= group.stop())
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000)
  })

  const pending = new Map<string, PendingRequest>()
  const drain = () => {
    for (const request of pending.values()) request.drain()
    pending.clear()
  }
  let replaying = options.acpSessionId != null && !options.replay
  let stopped = false
  let notified = false
  let prompts = 0
  let acpSessionId = options.acpSessionId
  let agent!: Agent

  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  // Claude and the MCP servers stay in the agent's group after it exits, until they're stopped too.
  void exited.then(end)
  const stop = async (): Promise<void> => {
    if (!stopped) {
      stopped = true
      drain()
      child.stdin.end()
      let grace: NodeJS.Timeout | undefined
      await Promise.race([exited, new Promise<void>((resolve) => (grace = setTimeout(resolve, STDIN_GRACE_MS)))])
      clearTimeout(grace)
    }
    await end()
  }

  // Parked before announcing, so an answer that arrives during the announcement finds its entry.
  const park = async <T>(event: AgentEvent & { type: 'request' }, entry: (resolve: (value: T) => void) => PendingRequest): Promise<T> => {
    const response = new Promise<T>((resolve) => pending.set(event.requestId, entry(resolve)))
    try {
      await options.onEvent(event)
    } catch (error) {
      pending.get(event.requestId)?.drain()
      pending.delete(event.requestId)
      throw error
    }
    return response
  }

  const client: Client & Record<string, unknown> = {
    async requestPermission(params) {
      const event = normalizeAcpPermission(randomUUID(), params, options.askTool) as AgentEvent & { type: 'request' }
      return park<RequestPermissionResponse>(event, (resolve) => ({
        resolve: (resolution) => {
          const optionId = typeof (resolution as { optionId?: unknown })?.optionId === 'string' ? (resolution as { optionId: string }).optionId : null
          resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } })
        },
        drain: () => resolve({ outcome: { outcome: 'cancelled' } }),
      }))
    },
    async sessionUpdate(params) {
      if (replaying) return
      for (const event of normalizeAcpUpdate(params.update, options.saveImage)) await options.onEvent(event)
    },
    async extNotification(method: string, params: Record<string, unknown>) {
      if (method === WAITING) {
        const taskIds = Array.isArray(params.tasks) ? params.tasks.filter((id): id is string => typeof id === 'string') : []
        await options.onEvent({ type: 'waiting_on', taskIds, crons: typeof params.crons === 'number' ? params.crons : 0 })
        return
      }
      const message = method === '_claude/sdkMessage' ? (params.message as RawMessage | undefined) : undefined
      const event = message?.type === 'system' ? rawEvent(message) : null
      if (event) await options.onEvent(event)
    },
  }
  // Claude Code's AskUserQuestion arrives as a form elicitation. Older SDKs name the hook unstable_.
  const createElicitation = async (params: CreateElicitationRequest): Promise<CreateElicitationResponse> => {
    if (params.mode !== 'form') return { action: 'decline' } as CreateElicitationResponse
    const event = normalizeAcpElicitation(randomUUID(), params)
    if (event.type !== 'request' || !event.questions?.length) return { action: 'decline' } as CreateElicitationResponse
    return park<CreateElicitationResponse>(event, (resolve) => ({
      resolve: (resolution) => resolve(acpElicitationResponse(params, resolution)),
      drain: () => resolve({ action: 'cancel' } as CreateElicitationResponse),
    }))
  }
  client.createElicitation = createElicitation
  client.unstable_createElicitation = createElicitation

  const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>)
  const connection = new ClientSideConnection((remote) => {
    agent = remote
    return client
  }, stream)

  const closed = (error?: Error) => {
    drain()
    if (stopped || notified) return
    notified = true
    stopped = true
    options.onClosed(error)
  }
  child.on('error', (error) => closed(error))
  child.on('exit', (code) => closed(code === 0 ? undefined : new Error(`Claude exited with code ${code ?? 'unknown'}.${stderr.trim() ? ` ${stderr.trim().split('\n').at(-1)}` : ''}`)))

  try {
    const initialized = await Promise.race([
      agent.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'gouda', version: '0.1.0' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      } as Parameters<Agent['initialize']>[0]),
      exited.then(() => {
        throw new Error(`Claude exited before it started.${stderr.trim() ? ` ${stderr.trim().split('\n').at(-1)}` : ''}`)
      }),
    ])
    const supportsLoad = initialized.agentCapabilities?.loadSession === true
    const supportsFork = initialized.agentCapabilities?.sessionCapabilities?.fork != null && agent.unstable_forkSession != null
    // Claude's ACP adapter reads `systemPrompt.append`, and the SDK options under `claudeCode.options`, from the session metadata.
    const claudeOptions = {
      ...(options.tools ? { tools: options.tools } : {}),
      ...(options.allowedTools?.length ? { allowedTools: options.allowedTools } : {}),
      ...(options.ownServersOnly ? { strictMcpConfig: true } : {}),
    }
    const meta = {
      _meta: {
        ...(options.systemPrompt ? { systemPrompt: { append: options.systemPrompt } } : {}),
        claudeCode: { ...(Object.keys(claudeOptions).length ? { options: claudeOptions } : {}), emitRawSDKMessages: RAW_MESSAGES },
      },
    }
    const mcpServers = options.mcpServers ?? []
    let modes: SessionModeState | null | undefined
    let config: SessionConfigOption[] | null | undefined

    const createSession = async () => {
      const created = await agent.newSession({ cwd: options.cwd, mcpServers, ...meta })
      acpSessionId = created.sessionId
      modes = created.modes
      config = created.configOptions
    }
    const startFresh = async (reason: string) => {
      await createSession()
      await options.onEvent({ type: 'diagnostic', level: 'warning', message: `${reason}, so it starts fresh and can't see the conversation above.` })
    }
    const fork = async (from: string) => {
      if (!supportsFork) return startFresh("This Claude can't fork sessions")
      try {
        const forked = await agent.unstable_forkSession!({ sessionId: from, cwd: options.cwd, mcpServers, ...meta })
        acpSessionId = forked.sessionId
        modes = forked.modes
        config = forked.configOptions
      } catch (error) {
        const code = error instanceof RequestError ? error.code : null
        if (code !== ACP_RESOURCE_NOT_FOUND && code !== ACP_INVALID_PARAMS) throw error
        await startFresh('Claude no longer has the session this one forked from')
      }
    }
    if (!acpSessionId && options.forkFrom) {
      await fork(options.forkFrom)
    } else if (acpSessionId && !supportsLoad) {
      await startFresh("This Claude can't resume earlier sessions")
    } else if (acpSessionId) {
      try {
        const loaded = await agent.loadSession!({ sessionId: acpSessionId, cwd: options.cwd, mcpServers, ...meta })
        modes = loaded?.modes
        config = loaded?.configOptions
      } catch (error) {
        const code = error instanceof RequestError ? error.code : null
        if (code !== ACP_RESOURCE_NOT_FOUND && code !== ACP_INVALID_PARAMS) throw error
        if (options.forkFrom) await fork(options.forkFrom)
        else await startFresh('Claude no longer has the earlier session')
      }
    } else {
      await createSession()
    }
    replaying = false
    // Claude starts every session, a loaded one too, on the model, effort and mode its own settings name. The model
    // goes first, since it decides which efforts and modes there are.
    const configure = async (configId: 'model' | 'effort', value: string | undefined) => {
      const option = config?.find((o) => o.id === configId)
      if (!value || option?.type !== 'select' || option.currentValue === value) return
      const offered = configChoices(option)
      if (!offered.some((c) => c.id === value)) {
        if (configId === 'model') {
          const named = (id: string) => offered.find((c) => c.id === id)?.name ?? id
          await options.onEvent({ type: 'diagnostic', level: 'warning', message: `Claude doesn’t offer the ${value} model in this session, so it runs on ${named(option.currentValue)}.` })
        }
        return
      }
      try {
        config = (await agent.setSessionConfigOption!({ sessionId: acpSessionId!, configId, value })).configOptions
        modes = acpConfigModes(config) ?? modes
      } catch (error) {
        await options.onEvent({ type: 'diagnostic', level: 'warning', message: `Claude couldn't switch to the ${value} ${configId}. ${error instanceof Error ? error.message : String(error)}` })
      }
    }
    await configure('model', options.model)
    await configure('effort', options.effort)
    if (modes && options.mode && options.mode !== modes.currentModeId) {
      const named = (id: string) => permissionModeName({ id, name: modes!.availableModes.find((m) => m.id === id)?.name ?? id })
      if (!modes.availableModes.some((m) => m.id === options.mode)) {
        await options.onEvent({ type: 'diagnostic', level: 'warning', message: `Claude doesn’t offer the ${named(options.mode)} permission mode in this session, so it runs in ${named(modes.currentModeId)}.` })
      } else {
        try {
          await agent.setSessionMode!({ sessionId: acpSessionId!, modeId: options.mode })
          modes = { ...modes, currentModeId: options.mode }
        } catch (error) {
          await options.onEvent({ type: 'diagnostic', level: 'warning', message: `Claude couldn't switch to the ${options.mode} permission mode. ${error instanceof Error ? error.message : String(error)}` })
        }
      }
    }
    if (modes) await options.onEvent(normalizeAcpModes(modes))
    const settings = config && normalizeAcpConfig(config)
    if (settings) await options.onEvent(settings)
  } catch (error) {
    await stop()
    throw error
  }
  void connection

  /** One prompt, the turn's own or one sent into it, settling with how its part of the turn ended. */
  const ask = async (text: string, blocks: ContentBlock[]): Promise<TurnReply> => {
    prompts++
    try {
      const response = await agent.prompt({ sessionId: acpSessionId!, prompt: [...blocks, ...(text ? [{ type: 'text' as const, text }] : [])] })
      const { usage } = response
      if (!usage) return { stopReason: response.stopReason }
      const tokens = { inputTokens: usage.inputTokens + (usage.cachedWriteTokens ?? 0), cacheReadTokens: usage.cachedReadTokens ?? 0, outputTokens: usage.outputTokens }
      return { stopReason: response.stopReason, tokens }
    } catch (error) {
      // The stream closes a moment before a dying agent exits. Waiting for the exit lets the session
      // report why it died, once, rather than a bare closed connection first.
      if (connection.signal.aborted && !stopped) {
        let grace: NodeJS.Timeout | undefined
        await Promise.race([exited, new Promise<void>((resolve) => (grace = setTimeout(resolve, EXIT_GRACE_MS)))])
        clearTimeout(grace)
      }
      throw error
    } finally {
      prompts--
      // A question the agent gave up on never hears a cancellation otherwise.
      if (!prompts) {
        for (const [requestId, request] of [...pending]) {
          request.drain()
          pending.delete(requestId)
          await options.onEvent({ type: 'request_resolved', requestId, resolution: { cancelled: true } })
        }
      }
    }
  }

  return {
    get acpSessionId() {
      return acpSessionId!
    },
    get busy() {
      return prompts > 0
    },
    sendTurn(text, blocks = []) {
      if (prompts) return Promise.reject(new Error('Claude is already working on a turn.'))
      return ask(text, blocks)
    },
    interject(text, blocks = []) {
      if (!prompts) return Promise.reject(new Error('Claude has no turn under way to send that into.'))
      return ask(text, blocks)
    },
    async cancel() {
      if (!prompts) return
      await agent.cancel({ sessionId: acpSessionId! })
      drain()
    },
    resolveRequest(requestId, resolution) {
      const request = pending.get(requestId)
      if (!request) throw new Error('That request is no longer pending.')
      pending.delete(requestId)
      request.resolve(resolution)
    },
    async remoteControl(enabled, name) {
      let response: Record<string, unknown>
      try {
        response = await connection.extMethod(REMOTE_CONTROL, { sessionId: acpSessionId!, enabled, ...(name ? { name } : {}) })
      } catch (error) {
        if (error instanceof RequestError && error.code === ACP_METHOD_NOT_FOUND) throw new RemoteControlUnsupported('This Claude’s adapter can’t share sessions with Remote Control.')
        throw error
      }
      if (!enabled) return null
      const url = (response.remoteControl as { session_url?: unknown } | null | undefined)?.session_url
      if (typeof url !== 'string') throw new Error('Claude didn’t say where claude.ai has the session.')
      return { url }
    },
    async setMode(modeId) {
      await agent.setSessionMode!({ sessionId: acpSessionId!, modeId })
    },
    async setConfig(configId, value) {
      const { configOptions } = await agent.setSessionConfigOption!({ sessionId: acpSessionId!, configId, value })
      for (const event of normalizeAcpSettings(configOptions)) await options.onEvent(event)
    },
    stop,
  }
}
