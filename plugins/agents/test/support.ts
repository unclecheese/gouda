import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { KeepAwakeSpawn } from '@gouda/server/keep-awake.ts'
import type { ClaudeGenerator, UsageReader } from '@gouda/server/claude.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { AgentEvent, AgentEventRecord, AgentToolCall } from '../src/contract/events.ts'
import { agentsPlugin, type AgentsPlugin, type AgentsPluginOptions } from '../src/server/plugin.ts'
import type { ExternalSession } from '../src/contract/external.ts'
import type { ContextSection } from '../src/server/context.ts'
import type { AgentTool } from '../src/server/tools.ts'
import type { UsageTiming } from '../src/server/usage.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'

export const FAKE_AGENT = fileURLToPath(new URL('./fake-agent.ts', import.meta.url))

export async function bootWithAgents(options: {
  dataDir?: string
  agentState?: string
  agentEnv?: Record<string, string>
  launch?: Parameters<typeof agentsPlugin>[0]
  claudeSessions?: ExternalSession[]
  sections?: ContextSection[]
  tools?: AgentTool[]
  images?: AgentsPluginOptions['images']
  /** Further plugins, or a function making them from the agents plugin for those that call it. */
  plugins?: ServerPlugin[] | ((agents: AgentsPlugin) => ServerPlugin[])
  /** Stands in for spawning `caffeinate`. */
  keepAwake?: KeepAwakeSpawn
  /** How long a session sits idle before its Claude stops. */
  idleMs?: number
  /** How many sessions' Claudes run at once before idle ones stop. */
  maxDrivers?: number
  /** Stands in for reading Claude's plan usage. */
  readUsage?: UsageReader
  usageTiming?: Partial<UsageTiming>
  /** How long a stopping child's process group gets after SIGTERM before SIGKILL. */
  killGraceMs?: number
  /** Stands in for asking Claude for a session's title. By default, asking fails and sessions keep their titles. */
  claude?: ClaudeGenerator
} = {}) {
  const agentState = options.agentState ?? (await mkdtemp(join(tmpdir(), 'gouda-fake-agent-')))
  const fake = { launch: () => ({ file: process.execPath, args: [FAKE_AGENT], env: { FAKE_AGENT_STATE: agentState, ...options.agentEnv } }) }
  const agents = agentsPlugin({ ...(options.launch ?? fake), listClaudeSessions: async () => options.claudeSessions ?? [], sections: options.sections, tools: options.tools, idleMs: options.idleMs, maxDrivers: options.maxDrivers, readUsage: options.readUsage && (() => options.readUsage!), usageTiming: options.usageTiming, images: options.images, claude: options.claude ?? noClaude })
  const others = typeof options.plugins === 'function' ? options.plugins(agents) : (options.plugins ?? [])
  const svc = await bootService({ dataDir: options.dataDir, keepAwake: options.keepAwake, killGraceMs: options.killGraceMs, plugins: [agents, ...others] })
  return { svc, agentState, agents }
}

/** Stands in for Claude in a test's agents plugin, so a prompt never asks the real one for a title. */
export const noClaude: ClaudeGenerator = async () => {
  throw new Error('There is no Claude in tests.')
}

export type SessionStart = {
  method: 'new' | 'load' | 'fork'
  meta: { systemPrompt?: { append?: string }; claudeCode?: { options?: { tools?: string[]; allowedTools?: string[]; strictMcpConfig?: boolean } } } | null
  mcpServers: McpServer[]
}

/**
 * The sessions the fake agent was asked to start or load, with the metadata each one carried. A line
 * the agent is still writing has no newline yet, so it's left for the next read.
 */
export const sessionStarts = (agentState: string): SessionStart[] => {
  const file = join(agentState, 'starts.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as SessionStart)
}

export type PromptReceived = { sessionId: string; text: string; blocks?: Array<Record<string, unknown> & { type: string }> }

/** Every prompt the fake agent was sent, in order, with the agent's own id for the session it went to and any blocks besides text. */
export const promptsReceived = (agentState: string): PromptReceived[] => {
  const file = join(agentState, 'prompts.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as PromptReceived)
}

/** The fake agent's own id for each session it started or loaded, with the pid of the process it ran in. */
export const agentProcesses = (agentState: string): { sessionId: string; pid: number }[] => {
  const file = join(agentState, 'processes.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as { sessionId: string; pid: number })
}

/** Whether a process is still there. Signal 0 only checks; nothing is sent. */
export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function primaryWorktree(svc: TestService): Promise<Worktree> {
  const project = await addProject(svc, await initRepo())
  return ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
}

export async function newSession(svc: TestService, worktree: Worktree): Promise<Session> {
  const res = await svc.post(`/v1/worktrees/${worktree.id}/sessions`)
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  return res.body as Session
}

export const transcript = async (svc: TestService, sessionId: string) =>
  ((await svc.get(`/v1/sessions/${sessionId}/events`)).body as AgentEventRecord[]).map((r) => r.event)

export const sessionState = async (svc: TestService, sessionId: string) =>
  ((await svc.get('/v1/sessions')).body as Session[]).find((s) => s.id === sessionId)?.state

export async function waitForState(svc: TestService, sessionId: string, state: Session['state']) {
  return waitFor(async () => (await sessionState(svc, sessionId)) === state)
}

export async function prompt(svc: TestService, sessionId: string, text: string) {
  const res = await svc.post(`/v1/sessions/${sessionId}/prompt`, { text })
  if (res.status !== 202) throw new Error(JSON.stringify(res.body))
}

/** Sends a prompt and waits for the turn to finish. */
export async function turn(svc: TestService, sessionId: string, text: string) {
  const before = (await transcript(svc, sessionId)).filter((e) => e.type === 'turn_completed').length
  await prompt(svc, sessionId, text)
  await waitFor(async () => {
    const events = await transcript(svc, sessionId)
    return events.filter((e) => e.type === 'turn_completed').length > before || events.at(-1)?.type === 'error'
  })
  return transcript(svc, sessionId)
}

/**
 * Has the fake agent call one of Gouda's tools over MCP in a turn of its own, and returns the call as
 * the transcript shows it: `output` is the tool's text, and a `failed` status an error result.
 */
export async function callTool(svc: TestService, sessionId: string, tool: string, input: object = {}): Promise<AgentToolCall> {
  const events = await turn(svc, sessionId, `mcp:${tool} ${JSON.stringify(input)}`)
  const call = events.flatMap((e) => (e.type === 'tool' ? [e.tool] : [])).at(-1)
  if (!call) throw new Error(`The turn made no tool call: ${JSON.stringify(events.at(-1))}`)
  return call
}

export type PermissionRequest = Extract<AgentEvent, { type: 'request' }>

/**
 * Has the fake agent call one of Gouda's tools that Claude must ask about, answers the permission
 * request it makes with `optionId`, and returns the request and the call as the transcript shows them.
 */
export async function callAskedTool(svc: TestService, sessionId: string, tool: string, input: object, optionId: string): Promise<{ request: PermissionRequest; call: AgentToolCall }> {
  const before = (await transcript(svc, sessionId)).length
  await prompt(svc, sessionId, `mcp:${tool} ${JSON.stringify(input)}`)
  const request = await waitFor(async () =>
    (await transcript(svc, sessionId)).slice(before).find((e): e is PermissionRequest => e.type === 'request' && e.kind === 'permission'))
  const answered = await svc.post(`/v1/sessions/${sessionId}/requests/${request.requestId}`, { optionId })
  if (answered.status !== 204) throw new Error(JSON.stringify(answered.body))
  const events = await waitFor(async () => {
    const after = (await transcript(svc, sessionId)).slice(before)
    return after.some((e) => e.type === 'turn_completed' || e.type === 'error') && after
  })
  const call = events.flatMap((e) => (e.type === 'tool' ? [e.tool] : [])).at(-1)
  if (!call) throw new Error(`The turn made no tool call: ${JSON.stringify(events.at(-1))}`)
  return { request, call }
}

/** The URL and bearer token the fake agent was last given for Gouda's MCP server. */
export const goudaServer = (agentState: string): { url: string; authorization: string } => {
  const server = sessionStarts(agentState).at(-1)?.mcpServers.find((s) => s.name === 'gouda')
  if (!server || !('url' in server)) throw new Error('No session was given the gouda MCP server.')
  return { url: server.url, authorization: server.headers.find((h) => h.name === 'Authorization')!.value }
}
