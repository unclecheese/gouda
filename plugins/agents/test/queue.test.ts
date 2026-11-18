import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { AgentEvent, QueueChanged, QueuedPrompt } from '../src/contract/events.ts'
import { bootWithAgents, newSession, primaryWorktree, prompt, transcript, turn, waitForState } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(dataDir?: string) {
  const { svc } = await bootWithAgents({ dataDir })
  running.push(svc)
  return svc
}

const send = async (svc: TestService, sessionId: string, text: string) => {
  const res = await svc.post(`/v1/sessions/${sessionId}/prompt`, { text })
  expect(res.status).toBe(202)
  return res.body as { queued: boolean }
}

const queue = async (svc: TestService, sessionId: string) => (await svc.get(`/v1/sessions/${sessionId}/queue`)).body as QueuedPrompt[]

const prompts = async (svc: TestService, sessionId: string) =>
  (await transcript(svc, sessionId)).flatMap((e) => (e.type === 'user_message' ? [e.text] : []))

const allow = async (svc: TestService, sessionId: string) => {
  const request = (await transcript(svc, sessionId)).find((e): e is Extract<AgentEvent, { type: 'request' }> => e.type === 'request')!
  await svc.post(`/v1/sessions/${sessionId}/requests/${request.requestId}`, { optionId: 'allow' })
}

test('a prompt sent mid-turn is queued, shown as queued, and starts the next turn when this one ends', async () => {
  const svc = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'permission')
  await waitForState(svc, session.id, 'needs_input')
  const stream = await svc.events()

  expect(await send(svc, session.id, 'echo next')).toEqual({ queued: true })
  const published = await stream.next((m) => m.channel === 'agents:queue')
  expect(published.payload).toEqual({ sessionId: session.id, queue: [{ id: expect.any(String), text: 'echo next' }] })
  expect(await queue(svc, session.id)).toEqual([{ id: expect.any(String), text: 'echo next' }])
  expect(await prompts(svc, session.id)).toEqual(['permission'])

  await allow(svc, session.id)
  await waitFor(async () => (await transcript(svc, session.id)).some((e) => e.type === 'assistant_message' && e.text === 'next'))
  expect(await prompts(svc, session.id)).toEqual(['permission', 'echo next'])
  expect(await queue(svc, session.id)).toEqual([])
  await waitForState(svc, session.id, 'idle')
})

test('a queued prompt can be removed before its turn starts, and never reaches Claude', async () => {
  const svc = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'permission')
  await waitForState(svc, session.id, 'needs_input')
  await send(svc, session.id, 'echo dropped')
  await send(svc, session.id, 'echo kept')
  const [dropped] = await queue(svc, session.id)

  expect((await svc.del(`/v1/sessions/${session.id}/queue/${dropped!.id}`)).status).toBe(204)
  expect((await queue(svc, session.id)).map((q) => q.text)).toEqual(['echo kept'])
  expect((await svc.del(`/v1/sessions/${session.id}/queue/${dropped!.id}`)).status).toBe(409)

  await allow(svc, session.id)
  await waitFor(async () => (await prompts(svc, session.id)).length === 2)
  await waitForState(svc, session.id, 'idle')
  expect(await prompts(svc, session.id)).toEqual(['permission', 'echo kept'])
})

test('interrupting a turn drops the prompts queued behind it', async () => {
  const svc = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  await send(svc, session.id, 'echo later')
  await svc.post(`/v1/sessions/${session.id}/cancel`)
  await waitForState(svc, session.id, 'idle')
  expect(await queue(svc, session.id)).toEqual([])
  expect(await prompts(svc, session.id)).toEqual(['wait'])
})

test('a prompt sent now goes into the turn under way, which Claude reads at its next step and carries on from', async () => {
  const svc = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'steer')
  await waitFor(async () => (await transcript(svc, session.id)).some((e) => e.type === 'tool'))
  const stream = await svc.events()

  const res = await svc.post(`/v1/sessions/${session.id}/prompt`, { text: 'echo steered', now: true })
  expect(res.body).toEqual({ queued: true })
  const sent = await stream.next((m) => m.channel === 'agents:queue' && (m.payload as QueueChanged).queue.some((q) => q.sent))
  expect(sent.payload).toEqual({ sessionId: session.id, queue: [{ id: expect.any(String), text: 'echo steered', sent: true }] })

  await waitFor(async () => (await transcript(svc, session.id)).some((e) => e.type === 'turn_completed'))
  const events = await transcript(svc, session.id)
  const said = events.flatMap((e) =>
    e.type === 'user_message' ? [`you: ${e.text}`] : e.type === 'assistant_message' && !e.text.startsWith('cwd=') ? [`claude: ${e.text}`] : e.type === 'turn_completed' ? [`ended ${e.stopReason}`] : [])
  expect(said).toEqual(['you: steer', 'you: echo steered', 'claude: steered', 'ended end_turn'])
  expect(events.findIndex((e) => e.type === 'tool')).toBeLessThan(events.findIndex((e) => e.type === 'user_message' && e.text === 'echo steered'))
  await waitForState(svc, session.id, 'idle')
  expect(await queue(svc, session.id)).toEqual([])
})

test('a queued prompt can be sent into the turn later, can’t be taken back once sent, and goes if the turn is interrupted', async () => {
  const svc = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  await send(svc, session.id, 'echo first')
  await send(svc, session.id, 'echo later')
  const [first, later] = await queue(svc, session.id)

  await waitFor(async () => (await svc.post(`/v1/sessions/${session.id}/queue/${later!.id}/now`)).status === 204)
  expect(await queue(svc, session.id)).toEqual([{ id: later!.id, text: 'echo later', sent: true }, { id: first!.id, text: 'echo first' }])
  expect((await svc.del(`/v1/sessions/${session.id}/queue/${later!.id}`)).status).toBe(409)
  expect((await svc.post(`/v1/sessions/${session.id}/queue/${later!.id}/branch`)).status).toBe(409)
  expect((await svc.post(`/v1/sessions/${session.id}/queue/nope/now`)).status).toBe(409)

  await svc.post(`/v1/sessions/${session.id}/cancel`)
  await waitForState(svc, session.id, 'idle')
  expect(await queue(svc, session.id)).toEqual([])
  expect(await prompts(svc, session.id)).toEqual(['wait'])
  const events = await turn(svc, session.id, 'echo after')
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'after' }))
})

test('an agent that dies mid-turn leaves the session errored, not running, with its queue dropped, and the next prompt works', async () => {
  const svc = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'die')
  await waitForState(svc, session.id, 'needs_input')
  await send(svc, session.id, 'echo queued')
  await allow(svc, session.id)
  await waitForState(svc, session.id, 'error')
  expect((await transcript(svc, session.id)).filter((e) => e.type === 'error')).toEqual([expect.objectContaining({ message: expect.stringMatching(/exited with code 3/) })])
  expect(await queue(svc, session.id)).toEqual([])
  expect(await prompts(svc, session.id)).toEqual(['die'])

  const events = await turn(svc, session.id, 'echo back')
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'back' }))
})

test('a session mid-turn when the service stops comes back idle and takes prompts', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-queue-'))
  const first = await boot(dataDir)
  const session = await newSession(first, await primaryWorktree(first))
  await prompt(first, session.id, 'wait')
  await waitForState(first, session.id, 'running')
  await first.service.close()

  const second = await boot(dataDir)
  await waitForState(second, session.id, 'idle')
  expect(await send(second, session.id, 'echo again')).toEqual({ queued: false })
  await waitFor(async () => (await transcript(second, session.id)).some((e) => e.type === 'assistant_message' && e.text === 'again'))
})
