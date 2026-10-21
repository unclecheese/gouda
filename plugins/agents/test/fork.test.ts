import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { AgentEvent, QueuedPrompt } from '../src/contract/events.ts'
import { bootWithAgents, newSession, primaryWorktree, prompt, promptsReceived, sessionStarts, sessionState, transcript, turn, waitForState } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(options: Parameters<typeof bootWithAgents>[0] = {}) {
  const booted = await bootWithAgents(options)
  running.push(booted.svc)
  return booted
}

async function fork(svc: TestService, sessionId: string): Promise<Session> {
  const res = await svc.post(`/v1/sessions/${sessionId}/fork`)
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  return res.body as Session
}

const said = (text: string) => expect.objectContaining({ type: 'assistant_message', text })

const queueOf = async (svc: TestService, sessionId: string) => (await svc.get(`/v1/sessions/${sessionId}/queue`)).body as QueuedPrompt[]

const branch = (svc: TestService, sessionId: string, promptId: string) => svc.post(`/v1/sessions/${sessionId}/queue/${promptId}/branch`)

test('a fork carries on from the conversation in the same worktree, showing the transcript so far, and each goes its own way', async () => {
  const { svc, agentState } = await boot()
  const worktree = await primaryWorktree(svc)
  const source = await newSession(svc, worktree)
  await turn(svc, source.id, 'echo one')
  await turn(svc, source.id, 'echo two')
  const before = await transcript(svc, source.id)

  const forked = await fork(svc, source.id)
  expect(forked).toMatchObject({ worktreeId: worktree.id, title: 'session 1 (fork)', state: 'idle', closedAt: null })
  expect(forked.id).not.toBe(source.id)
  expect(await transcript(svc, forked.id)).toEqual([...before, { type: 'diagnostic', level: 'info', message: 'Forked from session 1.' }])

  expect(await turn(svc, forked.id, 'history')).toContainEqual(said('seen 3'))
  expect(await turn(svc, source.id, 'history')).toContainEqual(said('seen 3'))
  expect(sessionStarts(agentState).map((s) => s.method)).toEqual(['new', 'fork'])
  const sessions = (await svc.get(`/v1/sessions?worktreeId=${worktree.id}`)).body as Session[]
  expect(sessions.map((s) => s.id)).toEqual([source.id, forked.id])
  expect(sessions[1]!.acpSessionId).not.toBe(sessions[0]!.acpSessionId)
  expect((await transcript(svc, source.id)).filter((e) => e.type === 'user_message')).toHaveLength(3)
})

test('a fork runs with the settings its session had, and is a person’s session', async () => {
  const { svc } = await boot()
  const source = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, source.id, 'echo one')
  await svc.put(`/v1/sessions/${source.id}/mode`, { mode: 'plan' })
  await svc.put(`/v1/sessions/${source.id}/model`, { model: 'opus' })
  const forked = await fork(svc, source.id)
  expect(forked).toMatchObject({ mode: 'plan', model: 'opus' })
  expect(await turn(svc, forked.id, 'mode')).toContainEqual(said('mode plan'))
})

test("a fork keeps its title when Claude's adapter reports one, and can be renamed", async () => {
  const { svc } = await boot()
  const source = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, source.id, 'echo one')
  const forked = await fork(svc, source.id)
  await turn(svc, forked.id, 'title From Claude')
  const title = async () => ((await svc.get('/v1/sessions')).body as Session[]).find((s) => s.id === forked.id)!.title
  expect(await title()).toBe('session 1 (fork)')
  await svc.patch(`/v1/sessions/${forked.id}`, { title: 'Try the other way' })
  expect(await title()).toBe('Try the other way')
})

test('a session is forked once it has a conversation, and not while Claude is working', async () => {
  const { svc } = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  await waitFor(async () => ((await svc.get('/v1/sessions')).body as Session[])[0]!.acpSessionId != null)
  expect((await svc.post(`/v1/sessions/${session.id}/fork`)).body).toMatchObject({ error: 'nothing_to_fork' })

  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  const busy = await svc.post(`/v1/sessions/${session.id}/fork`)
  expect(busy).toMatchObject({ status: 409, body: { error: 'turn_active' } })
  await svc.post(`/v1/sessions/${session.id}/cancel`)
  await waitForState(svc, session.id, 'idle')
  expect((await svc.post(`/v1/sessions/${session.id}/fork`)).status).toBe(201)
  expect((await svc.post('/v1/sessions/nope/fork')).status).toBe(404)
})

test('a fork stopped before its first turn branches again when Claude no longer has it', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-fork-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const agentEnv = { FAKE_AGENT_LAZY_FORK: '1' }
  const first = await boot({ dataDir, agentState, agentEnv })
  const source = await newSession(first.svc, await primaryWorktree(first.svc))
  await turn(first.svc, source.id, 'echo one')
  const forked = await fork(first.svc, source.id)
  await waitFor(async () => ((await first.svc.get('/v1/sessions')).body as Session[]).find((s) => s.id === forked.id)!.acpSessionId != null)
  await first.svc.service.close()

  const second = await boot({ dataDir, agentState, agentEnv })
  const events = await turn(second.svc, forked.id, 'history')
  expect(events).toContainEqual(said('seen 2'))
  expect(events.filter((e) => e.type === 'diagnostic' && e.level === 'warning')).toEqual([])
  expect(sessionStarts(agentState).map((s) => s.method)).toEqual(['new', 'fork', 'load', 'fork'])
})

test("a Claude that can't fork starts the fork fresh and says so", async () => {
  const { svc } = await boot({ agentEnv: { FAKE_AGENT_NO_FORK: '1' } })
  const source = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, source.id, 'echo one')
  const forked = await fork(svc, source.id)
  const events = await turn(svc, forked.id, 'history')
  expect(events).toContainEqual(expect.objectContaining({ type: 'diagnostic', level: 'warning', message: "This Claude can't fork sessions, so it starts fresh and can't see the conversation above." }))
  expect(events).toContainEqual(said('seen 1'))
})

test('a queued prompt branches into a session carrying on from the conversation so far, while the turn under way carries on', async () => {
  const { svc, agentState } = await boot()
  const worktree = await primaryWorktree(svc)
  const source = await newSession(svc, worktree)
  await turn(svc, source.id, 'echo one')
  await prompt(svc, source.id, 'permission')
  await waitForState(svc, source.id, 'needs_input')
  await prompt(svc, source.id, 'history')
  const [queued] = await queueOf(svc, source.id)

  const res = await branch(svc, source.id, queued!.id)
  expect(res.status).toBe(201)
  const branched = res.body as Session
  expect(branched).toMatchObject({ worktreeId: worktree.id, title: 'session 1 (branch)', closedAt: null })
  expect(await queueOf(svc, source.id)).toEqual([])

  await waitFor(async () => (await transcript(svc, branched.id)).some((e) => e.type === 'assistant_message' && e.text === 'seen 3'))
  await waitForState(svc, branched.id, 'idle')
  const events = await transcript(svc, branched.id)
  expect(events.filter((e) => e.type === 'request')).toEqual([])
  expect(events.filter((e) => e.type === 'user_message').map((e) => e.text)).toEqual(['echo one', 'permission', 'history'])
  expect(events).toContainEqual({ type: 'diagnostic', level: 'info', message: 'Branched from session 1 while Claude was still working there.' })
  expect(sessionStarts(agentState).map((s) => s.method)).toEqual(['new', 'fork'])
  expect(promptsReceived(agentState).at(-1)!.text).toMatch(/^history\n\nGouda branched this session off "session 1" while you were still working/)

  expect(await sessionState(svc, source.id)).toBe('needs_input')
  const request = (await transcript(svc, source.id)).find((e): e is Extract<AgentEvent, { type: 'request' }> => e.type === 'request')!
  await svc.post(`/v1/sessions/${source.id}/requests/${request.requestId}`, { optionId: 'allow' })
  await waitForState(svc, source.id, 'idle')
  expect((await transcript(svc, source.id)).filter((e) => e.type === 'user_message').map((e) => e.text)).toEqual(['echo one', 'permission'])
})

test('only a prompt still queued branches', async () => {
  const { svc } = await boot()
  const source = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, source.id, 'wait')
  await waitForState(svc, source.id, 'running')
  await prompt(svc, source.id, 'echo later')
  const [queued] = await queueOf(svc, source.id)
  await svc.del(`/v1/sessions/${source.id}/queue/${queued!.id}`)

  expect(await branch(svc, source.id, queued!.id)).toMatchObject({ status: 409, body: { error: 'prompt_gone' } })
  expect((await branch(svc, 'nope', queued!.id)).status).toBe(404)
  expect(((await svc.get('/v1/sessions')).body as Session[]).map((s) => s.id)).toEqual([source.id])
  await svc.post(`/v1/sessions/${source.id}/cancel`)
})

const branchFrom = (svc: TestService, sessionId: string, text = '') => svc.post(`/v1/sessions/${sessionId}/branch`, { text })

test('what’s written branches into a session carrying on from the conversation, as a fork while Claude isn’t working', async () => {
  const { svc, agentState } = await boot()
  const worktree = await primaryWorktree(svc)
  const source = await newSession(svc, worktree)
  await turn(svc, source.id, 'echo one')

  const res = await branchFrom(svc, source.id, 'history')
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  const branched = res.body as Session
  expect(branched).toMatchObject({ worktreeId: worktree.id, title: 'session 1 (fork)', closedAt: null })
  await waitFor(async () => (await transcript(svc, branched.id)).some((e) => e.type === 'assistant_message' && e.text === 'seen 2'))
  const events = await transcript(svc, branched.id)
  expect(events).toContainEqual({ type: 'diagnostic', level: 'info', message: 'Forked from session 1.' })
  expect(events.filter((e) => e.type === 'user_message').map((e) => e.text)).toEqual(['echo one', 'history'])
  expect(promptsReceived(agentState).at(-1)!.text).toBe('history')
  expect(sessionStarts(agentState).map((s) => s.method)).toEqual(['new', 'fork'])
  expect((await transcript(svc, source.id)).filter((e) => e.type === 'user_message').map((e) => e.text)).toEqual(['echo one'])
})

test('branching with nothing written mid-turn opens a session whose first prompt hears the work carries on elsewhere', async () => {
  const { svc, agentState } = await boot()
  const source = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, source.id, 'echo one')
  await prompt(svc, source.id, 'wait')
  await waitForState(svc, source.id, 'running')

  const res = await branchFrom(svc, source.id)
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  const branched = res.body as Session
  expect(branched.title).toBe('session 1 (branch)')
  expect(await transcript(svc, branched.id)).toContainEqual({ type: 'diagnostic', level: 'info', message: 'Branched from session 1 while Claude was still working there.' })
  expect(await sessionState(svc, branched.id)).toBe('idle')

  await turn(svc, branched.id, 'echo first')
  expect(promptsReceived(agentState).at(-1)!.text).toMatch(/^echo first\n\nGouda branched this session off "session 1" while you were still working/)
  await turn(svc, branched.id, 'echo second')
  expect(promptsReceived(agentState).at(-1)!.text).toBe('echo second')
  expect(await sessionState(svc, source.id)).toBe('running')
  await svc.post(`/v1/sessions/${source.id}/cancel`)
})

test('a session with no conversation yet, or closed, doesn’t branch', async () => {
  const { svc } = await boot()
  const worktree = await primaryWorktree(svc)
  const fresh = await newSession(svc, worktree)
  await waitFor(async () => ((await svc.get('/v1/sessions')).body as Session[]).find((s) => s.id === fresh.id)?.acpSessionId != null)
  expect(await branchFrom(svc, fresh.id, 'echo hi')).toMatchObject({ status: 409, body: { error: 'nothing_to_fork', message: 'There’s no conversation to branch yet. Send it here instead.' } })

  const closed = await newSession(svc, worktree)
  await turn(svc, closed.id, 'echo one')
  await svc.post(`/v1/sessions/${closed.id}/close`)
  expect(await branchFrom(svc, closed.id, 'echo hi')).toMatchObject({ status: 409, body: { error: 'session_closed' } })
  expect((await branchFrom(svc, 'nope')).status).toBe(404)
  expect(((await svc.get('/v1/sessions')).body as Session[]).map((s) => s.id).sort()).toEqual([fresh.id, closed.id].sort())
})
