import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { AgentEventRecord } from '../src/contract/events.ts'
import { agentsPlugin, type AgentsPlugin } from '../src/server/plugin.ts'
import type { ExternalSession } from '../src/contract/external.ts'
import type { ContextSection } from '../src/server/context.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'

export const FAKE_AGENT = fileURLToPath(new URL('./fake-agent.ts', import.meta.url))

export async function bootWithAgents(options: {
  dataDir?: string
  agentState?: string
  agentEnv?: Record<string, string>
  launch?: Parameters<typeof agentsPlugin>[0]
  claudeSessions?: ExternalSession[]
  sections?: ContextSection[]
  /** Further plugins, or a function making them from the agents plugin for those that call it. */
  plugins?: ServerPlugin[] | ((agents: AgentsPlugin) => ServerPlugin[])
} = {}) {
  const agentState = options.agentState ?? (await mkdtemp(join(tmpdir(), 'gouda-fake-agent-')))
  const fake = { launch: () => ({ file: process.execPath, args: [FAKE_AGENT], env: { FAKE_AGENT_STATE: agentState, ...options.agentEnv } }) }
  const agents = agentsPlugin({ ...(options.launch ?? fake), listClaudeSessions: async () => options.claudeSessions ?? [], sections: options.sections })
  const others = typeof options.plugins === 'function' ? options.plugins(agents) : (options.plugins ?? [])
  const svc = await bootService({ dataDir: options.dataDir, plugins: [agents, ...others] })
  return { svc, agentState, agents }
}

export type SessionStart = { method: 'new' | 'load'; meta: { systemPrompt?: { append?: string }; claudeCode?: { options?: { tools?: string[] } } } | null }

/**
 * The sessions the fake agent was asked to start or load, with the metadata each one carried. A line
 * the agent is still writing has no newline yet, so it's left for the next read.
 */
export const sessionStarts = (agentState: string): SessionStart[] => {
  const file = join(agentState, 'starts.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as SessionStart)
}

/** Every prompt the fake agent was sent, in order, with the agent's own id for the session it went to. */
export const promptsReceived = (agentState: string): { sessionId: string; text: string }[] => {
  const file = join(agentState, 'prompts.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as { sessionId: string; text: string })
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
