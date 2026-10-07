import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { AgentEventRecord } from '../src/contract/events.ts'
import type { TurnRequest } from '../src/contract/turns.ts'
import { bootWithAgents, newSession, primaryWorktree, promptsReceived, sessionState, transcript, turn } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const origin = { kind: 'workflow', runId: 'run-1', stepId: 'plan' } as const
const sessions = async () => (await svc!.get('/v1/sessions')).body as Session[]

async function boot() {
  const booted = await bootWithAgents()
  svc = booted.svc
  const worktree = await primaryWorktree(booted.svc)
  const request = (prompt: string, extra: Partial<TurnRequest> = {}): TurnRequest => ({
    worktreeId: worktree.id, prompt, title: 'Plan · Ship it', origin, signal: new AbortController().signal, ...extra,
  })
  return { ...booted, worktree, request }
}

test('a turn runs in a new session tagged with its origin, and resolves with the final message', async () => {
  const { agents, agentState, request, worktree } = await boot()
  const seen: AgentEventRecord[] = []

  const result = await agents.executeTurn(request('echo the plan is ready', { onEvent: (record) => seen.push(record) }))

  expect(result).toEqual({ status: 'ok', text: 'the plan is ready', structured: null, sessionId: expect.any(String) })
  expect(await sessions()).toEqual([expect.objectContaining({ id: result.sessionId, worktreeId: worktree.id, title: 'Plan · Ship it', origin })])
  expect(promptsReceived(agentState).map((p) => p.text)).toEqual(['echo the plan is ready'])
  expect(seen.map((r) => r.event)).toContainEqual({ type: 'user_message', text: 'echo the plan is ready' })
  expect(seen.at(-1)!.event).toEqual({ type: 'turn_completed', stopReason: 'end_turn' })
})

test('a session a person starts has no origin', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)
  expect(session).not.toHaveProperty('origin')
})

test('Claude can’t retitle a workflow session', async () => {
  const { agents, request } = await boot()
  const { sessionId } = await agents.executeTurn(request('title Something else'))
  expect((await sessions()).find((s) => s.id === sessionId)!.title).toBe('Plan · Ship it')
})

test('a turn given a session continues it, reopening it if it was closed', async () => {
  const { svc, agents, agentState, request } = await boot()
  const first = await agents.executeTurn(request('echo one'))
  await svc.post(`/v1/sessions/${first.sessionId}/close`)

  const second = await agents.executeTurn(request('history', { sessionId: first.sessionId }))

  expect(second).toMatchObject({ status: 'ok', text: 'seen 2', sessionId: first.sessionId })
  expect(await sessions()).toEqual([expect.objectContaining({ id: first.sessionId, closedAt: null })])
  const [a, b] = promptsReceived(agentState)
  expect(b!.sessionId).toBe(a!.sessionId)
})

test('aborting the signal cancels the turn', async () => {
  const { svc, agents, request } = await boot()
  const controller = new AbortController()
  const pending = agents.executeTurn(request('wait', { signal: controller.signal }))
  const session = await waitFor(async () => (await sessions())[0])
  await waitFor(async () => (await sessionState(svc, session.id)) === 'running')

  controller.abort()

  expect(await pending).toMatchObject({ status: 'cancelled', sessionId: session.id })
  expect((await transcript(svc, session.id)).at(-1)).toEqual({ type: 'turn_completed', stopReason: 'cancelled' })
})

test('a failed turn resolves as an error with the reason', async () => {
  const { agents, request } = await boot()
  expect(await agents.executeTurn(request('fail'))).toMatchObject({ status: 'error', error: 'Internal error' })
})

test('a session that can’t take the turn resolves as an error', async () => {
  const { svc, agents, request, worktree } = await boot()
  expect(await agents.executeTurn(request('   '))).toMatchObject({ status: 'error', error: 'Say something first.' })
  expect(await agents.executeTurn(request('echo x', { sessionId: 'nope' }))).toMatchObject({ status: 'error', sessionId: 'nope' })

  const busy = await newSession(svc, worktree)
  await turn(svc, busy.id, 'echo warm')
  await svc.post(`/v1/sessions/${busy.id}/prompt`, { text: 'wait' })
  await waitFor(async () => (await sessionState(svc, busy.id)) === 'running')
  expect(await agents.executeTurn(request('echo x', { sessionId: busy.id }))).toMatchObject({ status: 'error', error: expect.stringMatching(/still working/) })
  await svc.post(`/v1/sessions/${busy.id}/cancel`)
})
