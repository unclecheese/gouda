import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithAgents, newSession, primaryWorktree, prompt, transcript, turn, waitForState } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(dataDir: string, agentState: string, agentEnv?: Record<string, string>) {
  const { svc } = await bootWithAgents({ dataDir, agentState, agentEnv })
  running.push(svc)
  return svc
}

test('transcripts survive a restart and the session resumes its agent conversation', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-resume-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot(dataDir, agentState)
  const session = await newSession(first, await primaryWorktree(first))
  await turn(first, session.id, 'echo before restart')
  await first.service.close()

  const second = await boot(dataDir, agentState)
  const restored = ((await second.get('/v1/sessions')).body as Session[])[0]!
  expect(restored).toMatchObject({ id: session.id, state: 'idle', acpSessionId: expect.stringMatching(/^fake-/) })
  expect(await transcript(second, session.id)).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'before restart' }))

  const events = await turn(second, session.id, 'history')
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'seen 2' }))
  expect(events.some((e) => e.type === 'diagnostic')).toBe(false)
})

const SPEND = { FAKE_AGENT_USAGE: JSON.stringify({ input: 1000, output: 400, cost: 0.25 }) }

test('a session keeps what its turns spent across a restart, and a resumed Claude’s running cost isn’t counted twice', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-resume-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot(dataDir, agentState, SPEND)
  const session = await newSession(first, await primaryWorktree(first))
  await turn(first, session.id, 'echo one')
  await turn(first, session.id, 'echo two')
  await first.service.close()

  const second = await boot(dataDir, agentState, SPEND)
  await turn(second, session.id, 'echo three')

  const [resumed] = (await second.get('/v1/sessions')).body as Session[]
  expect(resumed!.usage).toEqual({ inputTokens: 3000, cacheReadTokens: 0, outputTokens: 1200, costUsd: 0.75, turns: 3 })
})

test('a session whose Claude starts afresh counts its new running cost from nothing', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-resume-'))
  const first = await boot(dataDir, await mkdtemp(join(tmpdir(), 'gouda-agent-')), SPEND)
  const session = await newSession(first, await primaryWorktree(first))
  await turn(first, session.id, 'echo one')
  await first.service.close()

  const second = await boot(dataDir, await mkdtemp(join(tmpdir(), 'gouda-agent-')), SPEND)
  await turn(second, session.id, 'echo two')

  const [fresh] = (await second.get('/v1/sessions')).body as Session[]
  expect(fresh!.usage).toEqual({ inputTokens: 2000, cacheReadTokens: 0, outputTokens: 800, costUsd: 0.5, turns: 2 })
})

test('a session the agent no longer has starts fresh and says so', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-resume-'))
  const first = await boot(dataDir, await mkdtemp(join(tmpdir(), 'gouda-agent-')))
  const session = await newSession(first, await primaryWorktree(first))
  await turn(first, session.id, 'echo hi')
  await first.service.close()

  const second = await boot(dataDir, await mkdtemp(join(tmpdir(), 'gouda-agent-')))
  const events = await turn(second, session.id, 'history')
  expect(events).toContainEqual(expect.objectContaining({ type: 'diagnostic', level: 'warning' }))
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'seen 1' }))
})

test('an agent that cannot load sessions starts fresh and says so', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-resume-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot(dataDir, agentState)
  const session = await newSession(first, await primaryWorktree(first))
  await turn(first, session.id, 'echo hi')
  await first.service.close()

  const second = await boot(dataDir, agentState, { FAKE_AGENT_NO_LOAD: '1' })
  const events = await turn(second, session.id, 'history')
  expect(events).toContainEqual(expect.objectContaining({ type: 'diagnostic', level: 'warning' }))
})

test("a renamed session keeps its name, even when Claude titles it later and after a restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-resume-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot(dataDir, agentState)
  const session = await newSession(first, await primaryWorktree(first))
  await turn(first, session.id, 'title From Claude')
  expect(((await first.get('/v1/sessions')).body as Session[])[0]!.title).toBe('From Claude')
  await first.patch(`/v1/sessions/${session.id}`, { title: 'Mine' })
  await turn(first, session.id, 'title Claude again')
  expect(((await first.get('/v1/sessions')).body as Session[])[0]!.title).toBe('Mine')
  await first.service.close()

  const second = await boot(dataDir, agentState)
  await turn(second, session.id, 'title Claude once more')
  expect(((await second.get('/v1/sessions')).body as Session[])[0]!.title).toBe('Mine')
})

test('a session that was mid-turn at shutdown comes back idle', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-resume-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot(dataDir, agentState)
  const session = await newSession(first, await primaryWorktree(first))
  await prompt(first, session.id, 'wait')
  await waitForState(first, session.id, 'running')
  await first.service.close()

  const second = await boot(dataDir, agentState)
  expect(((await second.get('/v1/sessions')).body as Session[])[0]!.state).toBe('idle')
})

test('the running count is exposed for the quit warning', async () => {
  const { svc } = await bootWithAgents()
  running.push(svc)
  const session = await newSession(svc, await primaryWorktree(svc))
  expect((await svc.get('/v1/sessions/running')).body).toEqual({ count: 0 })
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  expect((await svc.get('/v1/sessions/running')).body).toEqual({ count: 1 })
  await svc.post(`/v1/sessions/${session.id}/cancel`)
})
