import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { agentProcesses, alive, bootWithAgents, newSession, primaryWorktree, prompt, sessionStarts, sessionState, transcript, turn, waitForState } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const SPEND = { FAKE_AGENT_USAGE: JSON.stringify({ input: 1000, output: 400, cost: 0.25 }) }

const sessionOf = async (sessionId: string) => ((await svc!.get('/v1/sessions')).body as Session[]).find((s) => s.id === sessionId)!

/** The pids of the processes the fake agent has run a session in. */
const pidsOf = async (agentState: string, sessionId: string) => {
  const acpSessionId = (await sessionOf(sessionId)).acpSessionId
  return agentProcesses(agentState).filter((p) => p.sessionId === acpSessionId).map((p) => p.pid)
}

const running = async (agentState: string, sessionId: string) => (await pidsOf(agentState, sessionId)).some(alive)

const stopped = (agentState: string, sessionId: string) => waitFor(async () => !(await running(agentState, sessionId)))

test('an idle session’s Claude stops after a while, and its next prompt resumes the conversation', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'echo before stopping')
  await stopped(agentState, session.id)
  expect(await sessionState(svc, session.id)).toBe('idle')

  const events = await turn(svc, session.id, 'history')

  expect(sessionStarts(agentState).map((s) => s.method)).toEqual(['new', 'load'])
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'before stopping' }))
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'seen 2' }))
  expect(events.some((e) => e.type === 'diagnostic')).toBe(false)
})

test('a session that never takes a turn stops its Claude when idle too', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await waitFor(async () => (await pidsOf(agentState, session.id)).length > 0)

  await stopped(agentState, session.id)
})

test('a busy session’s Claude runs on past the idle time', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'wait')
  await waitFor(async () => (await pidsOf(agentState, session.id)).length > 0)
  await new Promise((resolve) => setTimeout(resolve, 400))

  expect(await running(agentState, session.id)).toBe(true)
})

test('what a session spent stays right across its Claude stopping and resuming', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100, agentEnv: SPEND }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'echo one')
  await stopped(agentState, session.id)
  await turn(svc, session.id, 'echo two')
  await stopped(agentState, session.id)
  await turn(svc, session.id, 'echo three')

  expect(sessionStarts(agentState).map((s) => s.method)).toEqual(['new', 'load', 'load'])
  expect((await sessionOf(session.id)).usage).toEqual({ inputTokens: 3000, cacheReadTokens: 0, outputTokens: 1200, costUsd: 0.75, turns: 3 })
})

test('a session in error stops its Claude when idle, stays in error, and its next prompt resumes it', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'fail')
  expect(await sessionState(svc, session.id)).toBe('error')

  await stopped(agentState, session.id)
  expect(await sessionState(svc, session.id)).toBe('error')

  const events = await turn(svc, session.id, 'history')
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: expect.stringMatching(/^seen /) }))
  expect(await sessionState(svc, session.id)).toBe('idle')
})

test('past the cap, starting a Claude stops the least recently used idle one', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ maxDrivers: 2 }))
  const worktree = await primaryWorktree(svc)
  const first = await newSession(svc, worktree)
  await turn(svc, first.id, 'echo one')
  const second = await newSession(svc, worktree)
  await turn(svc, second.id, 'echo two')
  await turn(svc, first.id, 'echo one again')

  const third = await newSession(svc, worktree)
  await turn(svc, third.id, 'echo three')

  await stopped(agentState, second.id)
  expect(await running(agentState, first.id)).toBe(true)
  expect(await running(agentState, third.id)).toBe(true)
  expect(await sessionState(svc, second.id)).toBe('idle')
  expect(await transcript(svc, second.id)).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'two' }))
})

test('the cap never stops a Claude mid-turn or waiting on an answer', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ maxDrivers: 2 }))
  const worktree = await primaryWorktree(svc)
  const busy = await newSession(svc, worktree)
  await prompt(svc, busy.id, 'wait')
  await waitForState(svc, busy.id, 'running')
  const asking = await newSession(svc, worktree)
  await prompt(svc, asking.id, 'permission')
  await waitForState(svc, asking.id, 'needs_input')
  const idle = await newSession(svc, worktree)
  await turn(svc, idle.id, 'echo idle')

  const latest = await newSession(svc, worktree)
  await turn(svc, latest.id, 'echo latest')

  await stopped(agentState, idle.id)
  expect(await running(agentState, busy.id)).toBe(true)
  expect(await running(agentState, asking.id)).toBe(true)
  expect(await running(agentState, latest.id)).toBe(true)
  expect(await sessionState(svc, busy.id)).toBe('running')
  expect(await sessionState(svc, asking.id)).toBe('needs_input')
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('a Claude with a background task runs on past the idle time, and stops once the task settles', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'background task-1 2000')
  await sleep(1200)
  expect(await running(agentState, session.id)).toBe(true)

  await stopped(agentState, session.id)
})

test('a Claude with a wakeup or cron set runs on past the idle time', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'wakeup')
  await sleep(1200)

  expect(await running(agentState, session.id)).toBe(true)
})

test('a turn Claude starts itself keeps it running past the idle time, until it ends', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'own-turn 2000')
  await sleep(1200)
  expect(await running(agentState, session.id)).toBe(true)

  await stopped(agentState, session.id)
})

test('the cap never stops a Claude with background work', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ maxDrivers: 1 }))
  const worktree = await primaryWorktree(svc)
  const waiting = await newSession(svc, worktree)
  await turn(svc, waiting.id, 'wakeup')
  const idle = await newSession(svc, worktree)
  await turn(svc, idle.id, 'echo idle')

  const latest = await newSession(svc, worktree)
  await turn(svc, latest.id, 'echo latest')

  await stopped(agentState, idle.id)
  expect(await running(agentState, waiting.id)).toBe(true)
})
