import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { EventMessage, TestService } from '@gouda/server/testkit'
import type { AgentEvent } from '../src/contract/events.ts'
import { bootWithAgents, newSession, primaryWorktree, transcript, turn } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

/** What the fake agent says each turn spent. */
const SPEND = { FAKE_AGENT_USAGE: JSON.stringify({ input: 1000, cachedRead: 3000, cachedWrite: 500, output: 400, cost: 0.25 }) }

const published = (received: EventMessage[], sessionId: string): Session[] =>
  received.flatMap((m) => (m.channel === 'agents:session' && (m.payload as Session).id === sessionId ? [m.payload as Session] : []))

const turnRows = async (sessionId: string) =>
  (await transcript(svc!, sessionId)).filter((e): e is Extract<AgentEvent, { type: 'turn_completed' }> => e.type === 'turn_completed')

test('a session republishes what it has spent and how full its context is, a cost that lands after the turn included', async () => {
  ;({ svc } = await bootWithAgents({ agentEnv: { ...SPEND, FAKE_AGENT_LATE_COST: '0.1' } }))
  const session = await newSession(svc, await primaryWorktree(svc))
  const stream = await svc.events()

  await turn(svc, session.id, 'echo hi')

  const latest = await waitFor(async () => {
    const last = published(stream.received, session.id).at(-1)
    return last?.usage && Math.abs(last.usage.costUsd - 0.35) < 1e-6 ? last : null
  })
  expect(latest.state).toBe('idle')
  expect(latest.usage).toEqual({ inputTokens: 1500, cacheReadTokens: 3000, outputTokens: 400, costUsd: expect.closeTo(0.35, 6), turns: 1 })
  expect(latest.contextWindow).toEqual({ used: 1000, size: 200_000 })
  stream.close()
})

test('usage that changes many times in a turn is republished about once a second, ending on the latest figures', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await waitFor(async () => ((await svc!.get('/v1/sessions')).body as Session[]).find((s) => s.id === session.id)?.acpSessionId)
  const stream = await svc.events()

  await turn(svc, session.id, 'costs 30')

  const latest = await waitFor(async () => {
    const last = published(stream.received, session.id).at(-1)
    return last?.usage && Math.abs(last.usage.costUsd - 0.3) < 1e-6 ? last : null
  })
  expect(latest.contextWindow).toEqual({ used: 30_000, size: 200_000 })
  expect(published(stream.received, session.id).length).toBeLessThanOrEqual(5)
  stream.close()
})

test('what a session and its turns spent is kept to a millionth of a dollar, so sums of costs read as written', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))

  await turn(svc, session.id, 'costs 30')

  expect((await turnRows(session.id))[0]?.usage?.costUsd).toBe(0.3)
  const sessions = (await svc.get('/v1/sessions')).body as Session[]
  expect(sessions.find((s) => s.id === session.id)?.usage?.costUsd).toBe(0.3)
})

test('each completed turn says what it spent, a cost that lands after it included', async () => {
  ;({ svc } = await bootWithAgents({ agentEnv: { ...SPEND, FAKE_AGENT_LATE_COST: '0.1' } }))
  const session = await newSession(svc, await primaryWorktree(svc))

  await turn(svc, session.id, 'echo one')
  await waitFor(async () => Math.abs(((await turnRows(session.id))[0]?.usage?.costUsd ?? 0) - 0.35) < 1e-6)
  await turn(svc, session.id, 'echo two')
  await waitFor(async () => Math.abs(((await turnRows(session.id))[1]?.usage?.costUsd ?? 0) - 0.35) < 1e-6)

  const spent = { inputTokens: 1500, cacheReadTokens: 3000, outputTokens: 400, costUsd: expect.closeTo(0.35, 6), turns: 1 }
  expect(await turnRows(session.id)).toEqual([
    { type: 'turn_completed', stopReason: 'end_turn', usage: spent },
    { type: 'turn_completed', stopReason: 'end_turn', usage: spent },
  ])
})

test('a Claude Code session offered for resuming says what it cost when Gouda ran it before', async () => {
  ;({ svc } = await bootWithAgents({
    agentEnv: SPEND,
    claudeSessions: [{ id: 'ext-1', title: 'Header fix', updatedAt: 2 }, { id: 'ext-2', title: 'Never here', updatedAt: 1 }],
  }))
  const worktree = await primaryWorktree(svc)
  const resumed = (await svc.post(`/v1/worktrees/${worktree.id}/sessions`, { resume: 'ext-1' })).body as Session
  await turn(svc, resumed.id, 'echo hi')
  await svc.post(`/v1/sessions/${resumed.id}/close`)

  const offered = (await svc.get(`/v1/worktrees/${worktree.id}/claude-sessions`)).body
  expect(offered).toEqual([
    { id: 'ext-1', title: 'Header fix', updatedAt: 2, costUsd: 0.25 },
    { id: 'ext-2', title: 'Never here', updatedAt: 1 },
  ])
})
