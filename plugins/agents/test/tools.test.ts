import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { z } from 'zod'
import type { Project, Session } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import { agentsPlugin } from '../src/server/plugin.ts'
import { agentTool, DECLINED, ToolError } from '../src/server/tools.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { AgentEventRecord } from '../src/contract/events.ts'
import { bootWithAgents, callAskedTool, callTool, goudaServer, newSession, primaryWorktree, prompt, sessionStarts, sessionState, transcript, turn, type PermissionRequest } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const lookup = agentTool({
  name: 'lookup',
  description: 'Says who is asking.',
  input: z.object({ word: z.string() }),
  risk: 'read',
  row: ({ word }) => ({ verb: 'look', subject: `up ${word}` }),
  handler: ({ word }, { sessionId, worktreeId, origin, toolCallId }) => ({ word, sessionId, worktreeId, origin, toolCallId }),
})

const broken = agentTool({
  name: 'broken',
  description: 'Always fails.',
  input: z.object({}),
  risk: 'write',
  row: () => ({ verb: 'break', subject: 'things' }),
  handler: () => {
    throw new ToolError('That went wrong.')
  },
})

const posted: string[] = []

const post = agentTool({
  name: 'post',
  description: 'Says something in public.',
  input: z.object({ text: z.string() }),
  risk: 'write',
  approval: 'ask',
  row: ({ text }) => ({ verb: 'posted', action: 'post', subject: text }),
  handler: ({ text }) => {
    posted.push(text)
    return `posted ${text}`
  },
})

const shouted: { text: string; allowed: unknown }[] = []

const shout = agentTool({
  name: 'shout',
  description: 'Says something, out loud when it is in capitals.',
  input: z.object({ text: z.string() }),
  risk: 'write',
  approval: 'ask',
  asks: ({ text }) => text === text.toUpperCase(),
  row: ({ text }) => ({ verb: 'shouted', action: 'shout', subject: text }),
  handler: ({ text }, { allowed }) => {
    shouted.push({ text, allowed })
    return `shouted ${text}`
  },
})

const ONCE_ONLY = [{ id: 'allow', label: 'Allow', kind: 'allow_once' }, { id: 'reject', label: 'Reject', kind: 'reject_once' }]

async function boot(options: Parameters<typeof bootWithAgents>[0] = {}) {
  posted.length = 0
  shouted.length = 0
  const booted = await bootWithAgents({ tools: [lookup, broken, post, shout], ...options })
  svc = booted.svc
  return { ...booted, worktree: await primaryWorktree(booted.svc) }
}

const initialize = (url: string, authorization?: string) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }),
  })

test('new and loaded sessions get Gouda’s MCP server with a token of their own, and may call each of its tools without Claude asking', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-tools-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot({ dataDir, agentState })
  const session = await newSession(first.svc, first.worktree)
  await turn(first.svc, session.id, 'echo hi')
  await first.svc.service.close()
  const second = await boot({ dataDir, agentState })
  await turn(second.svc, session.id, 'echo again')

  const starts = sessionStarts(agentState)
  expect(starts.map((start) => start.method)).toEqual(['new', 'load'])
  for (const start of starts) {
    expect(start.meta?.claudeCode?.options?.allowedTools).toEqual(['mcp__gouda__worktree_context', 'mcp__gouda__worktree_create', 'mcp__gouda__mark_unread', 'mcp__gouda__lookup', 'mcp__gouda__broken', 'mcp__gouda__post', 'mcp__gouda__shout'])
    expect(start.mcpServers).toEqual([{ type: 'http', name: 'gouda', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/), headers: [{ name: 'Authorization', value: expect.stringMatching(/^Bearer \w+$/) }] }])
  }
  expect(starts[1]!.mcpServers[0]).toMatchObject({ url: `${second.svc.url}/mcp` })
  expect(starts[0]!.mcpServers).not.toEqual(starts[1]!.mcpServers)
})

test('a tool call reaches the tool with the session, its worktree and the call’s own id, and reads as a friendly row', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  const call = await callTool(svc, session.id, 'lookup', { word: 'cheese' })

  expect(call).toMatchObject({ status: 'completed', title: 'Look up cheese', verb: 'look', subject: 'up cheese' })
  expect(JSON.parse(call.output!)).toEqual({ word: 'cheese', sessionId: session.id, worktreeId: worktree.id, origin: null, toolCallId: call.id })
  expect(JSON.stringify(await transcript(svc, session.id))).not.toContain('mcp__gouda__')
})

test('each session’s tools are scoped to its own worktree', async () => {
  const { svc, worktree } = await boot()
  const other = await createWorktree(svc, { id: worktree.projectId } as Project, { name: 'other' })
  const here = await newSession(svc, worktree)
  const there = await newSession(svc, other)

  expect(JSON.parse((await callTool(svc, here.id, 'lookup', { word: 'a' })).output!)).toMatchObject({ worktreeId: worktree.id })
  expect(JSON.parse((await callTool(svc, there.id, 'lookup', { word: 'b' })).output!)).toMatchObject({ worktreeId: other.id })
})

test('a workflow session’s tools know the run it belongs to', async () => {
  const { agents, svc, worktree } = await boot()
  const origin = { kind: 'workflow', runId: 'run-1', stepId: 'plan' } as const
  const { sessionId } = await agents.executeTurn({ worktreeId: worktree.id, prompt: 'mcp:lookup {"word":"run"}', title: 'Plan', origin, signal: new AbortController().signal })

  const call = (await transcript(svc, sessionId)).flatMap((e) => (e.type === 'tool' ? [e.tool] : []))[0]!
  expect(JSON.parse(call.output!)).toMatchObject({ sessionId, origin })
})

test('bad input returns the validation message, and a failing tool says what went wrong', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  const invalid = await callTool(svc, session.id, 'lookup', { word: 3 })
  expect(invalid).toMatchObject({ status: 'failed', title: 'Tool lookup' })
  expect(invalid.output).toMatch(/expected string.*\n.*word/i)

  expect(await callTool(svc, session.id, 'broken')).toMatchObject({ status: 'failed', title: 'Break things', output: 'That went wrong.' })
})

for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions', 'auto']) {
  test(`in Claude’s ${mode} permission mode, each call to a tool that asks shows Gouda’s one card, and runs only once allowed`, async () => {
    const { svc, worktree } = await boot()
    const session = await newSession(svc, worktree)
    await waitFor(async () => ((await svc.get('/v1/sessions')).body as Session[]).find((s) => s.id === session.id)?.modes)
    expect((await svc.put(`/v1/sessions/${session.id}/mode`, { mode })).status).toBe(200)

    const declined = await callAskedTool(svc, session.id, 'post', { text: 'hello' }, 'reject')
    expect(declined.request).toMatchObject({ kind: 'permission', title: 'Post hello', body: 'Text: hello', options: ONCE_ONLY })
    expect(declined.call).toMatchObject({ status: 'failed', title: 'Declined: post hello', verb: 'declined', subject: 'post hello', output: DECLINED })
    expect(posted).toEqual([])

    const allowed = await callAskedTool(svc, session.id, 'post', { text: 'hello' }, 'allow')
    expect(allowed.call).toMatchObject({ status: 'completed', title: 'Posted hello', output: 'posted hello' })
    const again = await callAskedTool(svc, session.id, 'post', { text: 'again' }, 'allow')
    expect(again.request).toMatchObject({ title: 'Post again', options: ONCE_ONLY })

    expect(posted).toEqual(['hello', 'again'])
    expect((await transcript(svc, session.id)).filter((e) => e.type === 'request')).toHaveLength(3)
  })
}

test('a tool that asks about some calls runs the others unasked, and only an asked call gets what was allowed', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  expect(await callTool(svc, session.id, 'shout', { text: 'quiet' })).toMatchObject({ status: 'completed', title: 'Shouted quiet' })
  const asked = await callAskedTool(svc, session.id, 'shout', { text: 'LOUD' }, 'allow')
  expect(asked.request).toMatchObject({ title: 'Shout LOUD' })
  expect(asked.call).toMatchObject({ status: 'completed', title: 'Shouted LOUD' })

  expect(shouted).toEqual([{ text: 'quiet', allowed: undefined }, { text: 'LOUD', allowed: { text: 'LOUD' } }])
  expect((await transcript(svc, session.id)).filter((e) => e.type === 'request')).toHaveLength(1)
})

test('a call waiting on Gouda’s card reads as what it asks to do, and the session needs you', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  await prompt(svc, session.id, 'mcp:post {"text":"hello"}')
  const request = await waitFor(async () => (await transcript(svc, session.id)).find((e): e is PermissionRequest => e.type === 'request'))

  expect((await transcript(svc, session.id)).find((e) => e.type === 'tool')).toMatchObject({ tool: { title: 'Post hello', verb: 'post', subject: 'hello' } })
  expect(await sessionState(svc, session.id)).toBe('needs_input')
  await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { optionId: 'allow' })
  await waitFor(async () => (await transcript(svc, session.id)).some((e) => e.type === 'turn_completed'))
  expect(await sessionState(svc, session.id)).toBe('idle')
})

test('interrupting the turn withdraws Gouda’s card, and the tool doesn’t run', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  await prompt(svc, session.id, 'mcp:post {"text":"hello"}')
  const request = await waitFor(async () => (await transcript(svc, session.id)).find((e): e is PermissionRequest => e.type === 'request'))
  await svc.post(`/v1/sessions/${session.id}/cancel`)

  const events = await waitFor(async () => {
    const events = await transcript(svc, session.id)
    return events.some((e) => e.type === 'turn_completed') && events
  })
  expect(events.find((e) => e.type === 'request')).toMatchObject({ requestId: request.requestId, resolution: { cancelled: true } })
  expect(events.find((e) => e.type === 'tool')).toMatchObject({ tool: { status: 'failed', title: 'Declined: post hello' } })
  expect(posted).toEqual([])
  expect((await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { optionId: 'allow' })).status).toBe(409)
})

test('a call Claude stops waiting on withdraws Gouda’s card while the turn carries on, and the tool doesn’t run', async () => {
  const { svc, agentState, worktree } = await boot()
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, 'wait')
  await waitFor(async () => sessionStarts(agentState).length > 0 && (await sessionState(svc, session.id)) === 'running')
  const { url, authorization } = goudaServer(agentState)
  const dropped = new AbortController()

  const call = fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post', arguments: { text: 'late' } } }),
    signal: dropped.signal,
  }).catch(() => null)
  const request = await waitFor(async () => (await transcript(svc, session.id)).find((e): e is PermissionRequest => e.type === 'request'))
  dropped.abort()
  await call

  await waitFor(async () => (await transcript(svc, session.id)).some((e) => e.type === 'request' && e.requestId === request.requestId && e.resolution != null))
  expect(await sessionState(svc, session.id)).toBe('running')
  expect((await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { optionId: 'allow' })).status).toBe(409)
  expect(posted).toEqual([])
  await svc.post(`/v1/sessions/${session.id}/cancel`)
})

test('a workflow session can’t call a tool that asks without a person: its card waits for someone to answer, as any session’s does', async () => {
  const { agents, svc, worktree } = await boot()
  const raised: AgentEventRecord[] = []
  const running = agents.executeTurn({
    worktreeId: worktree.id, prompt: 'mcp:post {"text":"from a run"}', title: 'Plan', origin: { kind: 'workflow', runId: 'run-1', stepId: 'plan' },
    signal: new AbortController().signal,
    onEvent: (record) => void (record.event.type === 'request' && record.event.resolution === undefined && raised.push(record)),
  })

  const { sessionId, event } = await waitFor(async () => raised[0])
  expect(event).toMatchObject({ kind: 'permission', title: 'Post from a run', options: ONCE_ONLY })
  expect(await sessionState(svc, sessionId)).toBe('needs_input')
  expect(posted).toEqual([])

  await svc.post(`/v1/sessions/${sessionId}/requests/${(event as PermissionRequest).requestId}`, { optionId: 'allow' })
  await running
  expect(posted).toEqual(['from a run'])
})

test('a card Claude raises itself for one of Gouda’s tools offers this call only, and never shows the tool’s MCP name', async () => {
  const { svc, worktree } = await boot({ agentEnv: { FAKE_AGENT_PERMISSIONS: 'ask' } })
  const session = await newSession(svc, worktree)

  const { request, call } = await callAskedTool(svc, session.id, 'lookup', { word: 'cheese' }, 'allow')

  expect(request).toMatchObject({ kind: 'permission', title: 'Look up cheese', options: ONCE_ONLY })
  expect(call).toMatchObject({ status: 'completed', title: 'Look up cheese' })
  expect(JSON.stringify(await transcript(svc, session.id))).not.toContain('mcp__gouda__')
})

test('the endpoint refuses an unknown token, and a session’s token once its Claude stops', async () => {
  const { svc, agentState, worktree } = await boot()
  const session = await newSession(svc, worktree)
  await turn(svc, session.id, 'echo hi')
  const { url, authorization } = goudaServer(agentState)

  expect((await initialize(url)).status).toBe(401)
  expect((await initialize(url, 'Bearer nope')).status).toBe(401)
  expect((await initialize(url, `Bearer ${svc.token}`)).status).toBe(401)
  expect((await initialize(url, authorization)).status).toBe(200)

  await svc.post(`/v1/sessions/${session.id}/close`)
  expect((await initialize(url, authorization)).status).toBe(401)
})

test('a turn that starts while its session is stopping never runs Claude with a revoked token', async () => {
  const { agents, agentState, worktree } = await boot()
  const origin = { kind: 'workflow', runId: 'run-1', stepId: 'plan' } as const
  const signal = new AbortController().signal
  const { sessionId } = await agents.executeTurn({ worktreeId: worktree.id, prompt: 'echo hi', title: 'Plan', origin, signal })

  const stopping = agents.stopRunSessions('run-1')
  const late = await agents.executeTurn({ worktreeId: worktree.id, sessionId, prompt: 'mcp:lookup {"word":"late"}', title: 'Plan', origin, signal })
  await stopping

  expect(late).toMatchObject({ status: 'error', error: 'The session stopped before Claude started.' })
  expect(sessionStarts(agentState)).toHaveLength(1)
})

test('a read-only turn gets the built-in tools that read, Gouda’s tools that read, and none of the user’s MCP servers', async () => {
  const { agents, agentState, svc, worktree } = await boot()
  const { sessionId } = await agents.executeTurn({
    worktreeId: worktree.id, prompt: 'mcp:lookup {"word":"x"}', readOnly: true, title: 'Decide', origin: { kind: 'workflow', runId: 'r', stepId: 's' }, signal: new AbortController().signal,
  })

  const [start] = sessionStarts(agentState)
  expect(start!.meta?.claudeCode?.options).toEqual({ tools: ['Read', 'Grep', 'Glob'], allowedTools: ['mcp__gouda__worktree_context', 'mcp__gouda__lookup'], strictMcpConfig: true })
  expect((await transcript(svc, sessionId)).find((e) => e.type === 'tool')).toMatchObject({ tool: { status: 'completed' } })

  const { url, authorization } = goudaServer(agentState)
  const rpc = async (method: string, params: object) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    return ((await res.json()) as { result: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] } }).result
  }
  expect((await rpc('tools/list', {})).tools!.map((tool) => tool.name)).toEqual(['worktree_context', 'lookup'])
  expect(await rpc('tools/call', { name: 'broken', arguments: {} })).toEqual({ isError: true, content: [{ type: 'text', text: 'broken changes things, and this session may only look.' }] })
})

test('two tools can’t share a name', () => {
  expect(() => agentsPlugin({ tools: [lookup, lookup] })).toThrow('Two agent tools are named lookup.')
})
