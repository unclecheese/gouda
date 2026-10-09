import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { z } from 'zod'
import type { Project } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import { agentsPlugin } from '../src/server/plugin.ts'
import { agentTool, ToolError } from '../src/server/tools.ts'
import { bootWithAgents, callAskedTool, callTool, goudaServer, newSession, primaryWorktree, sessionStarts, transcript, turn } from './support.ts'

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
  handler: ({ word }, { sessionId, worktreeId, origin }) => ({ word, sessionId, worktreeId, origin }),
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

const post = agentTool({
  name: 'post',
  description: 'Says something in public.',
  input: z.object({ text: z.string() }),
  risk: 'write',
  approval: 'ask',
  row: ({ text }) => ({ verb: 'posted', action: 'post', subject: text }),
  handler: ({ text }) => `posted ${text}`,
})

async function boot(options: Parameters<typeof bootWithAgents>[0] = {}) {
  const booted = await bootWithAgents({ tools: [lookup, broken, post], ...options })
  svc = booted.svc
  return { ...booted, worktree: await primaryWorktree(booted.svc) }
}

const initialize = (url: string, authorization?: string) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }),
  })

test('new and loaded sessions get Gouda’s MCP server with a token of their own, and may use its auto tools without asking', async () => {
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
    expect(start.meta?.claudeCode?.options?.allowedTools).toEqual(['mcp__gouda__worktree_context', 'mcp__gouda__lookup', 'mcp__gouda__broken'])
    expect(start.mcpServers).toEqual([{ type: 'http', name: 'gouda', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/), headers: [{ name: 'Authorization', value: expect.stringMatching(/^Bearer \w+$/) }] }])
  }
  expect(starts[1]!.mcpServers[0]).toMatchObject({ url: `${second.svc.url}/mcp` })
  expect(starts[0]!.mcpServers).not.toEqual(starts[1]!.mcpServers)
})

test('a tool call reaches the tool with the session and its worktree, and reads as a friendly row', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  const call = await callTool(svc, session.id, 'lookup', { word: 'cheese' })

  expect(call).toMatchObject({ status: 'completed', title: 'Look up cheese', verb: 'look', subject: 'up cheese' })
  expect(JSON.parse(call.output!)).toEqual({ word: 'cheese', sessionId: session.id, worktreeId: worktree.id, origin: null })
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

test('a tool that asks runs once Claude’s permission request is allowed, and not when it is turned down', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  const allowed = await callAskedTool(svc, session.id, 'post', { text: 'hello' }, 'allow')
  expect(allowed.request).toMatchObject({ kind: 'permission', title: 'Post hello', body: 'Text: hello', options: [{ id: 'allow_always' }, { id: 'allow', kind: 'allow_once' }, { id: 'reject', kind: 'reject_once' }] })
  expect(allowed.call).toMatchObject({ status: 'completed', title: 'Posted hello', output: 'posted hello' })

  const declined = await callAskedTool(svc, session.id, 'post', { text: 'again' }, 'reject')
  expect(declined.call).toMatchObject({ status: 'failed', title: 'Posted again', output: 'The user declined this tool call.' })
})

test('a tool allowed for the session runs unasked from then on', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  await callAskedTool(svc, session.id, 'post', { text: 'one' }, 'allow_always')
  expect(await callTool(svc, session.id, 'post', { text: 'two' })).toMatchObject({ status: 'completed', output: 'posted two' })
  expect((await transcript(svc, session.id)).filter((e) => e.type === 'request')).toHaveLength(1)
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

test('a turn held to a set of tools gets none of Gouda’s', async () => {
  const { agents, agentState, svc, worktree } = await boot()
  const { sessionId } = await agents.executeTurn({
    worktreeId: worktree.id, prompt: 'mcp:lookup {"word":"x"}', tools: [], title: 'Decide', origin: { kind: 'workflow', runId: 'r', stepId: 's' }, signal: new AbortController().signal,
  })

  expect(sessionStarts(agentState)).toEqual([{ method: 'new', meta: { claudeCode: { options: { tools: [] } } }, mcpServers: [] }])
  expect((await transcript(svc, sessionId)).find((e) => e.type === 'tool')).toMatchObject({ tool: { status: 'failed', output: 'No gouda MCP server.' } })
})

test('two tools can’t share a name', () => {
  expect(() => agentsPlugin({ tools: [lookup, lookup] })).toThrow('Two agent tools are named lookup.')
})
