import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithAgents, newSession, primaryWorktree, turn } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(options: Parameters<typeof bootWithAgents>[0] = {}) {
  const booted = await bootWithAgents(options)
  running.push(booted.svc)
  return booted
}

const sessionNamed = async (svc: TestService, id: string) => ((await svc.get('/v1/sessions')).body as Session[]).find((s) => s.id === id)

/** Waits for Claude to have reported the session's models, and returns the session then. */
const withModels = (svc: TestService, id: string) => waitFor(async () => {
  const session = await sessionNamed(svc, id)
  return session?.models?.length ? session : null
})

/** The `session/set_config_option` calls the fake agent took, in order. */
const configSet = (agentState: string): { sessionId: string; configId: string; value: string }[] => {
  const file = join(agentState, 'config.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line))
}

const said = (text: string) => expect.objectContaining({ type: 'assistant_message', text })

test('a session carries the models and effort levels Claude offers it, and the ones it runs with', async () => {
  const { svc } = await boot()
  const session = await withModels(svc, (await newSession(svc, await primaryWorktree(svc))).id)
  expect(session.model).toBe('default')
  expect(session.models).toEqual([
    { id: 'default', name: 'Default (recommended)', description: 'Opus · Best for everyday tasks' },
    { id: 'opus', name: 'Opus', description: 'For complex work' },
    { id: 'haiku', name: 'Haiku', description: 'Fastest for quick answers' },
  ])
  expect(session.effort).toBe('default')
  expect(session.efforts!.map((e) => e.id)).toEqual(['default', 'low', 'medium', 'high', 'max'])
})

test('changing the model or effort sets it on the live session', async () => {
  const { svc, agentState } = await boot()
  const session = await withModels(svc, (await newSession(svc, await primaryWorktree(svc))).id)

  const model = await svc.put(`/v1/sessions/${session.id}/model`, { model: 'opus' })
  expect(model.status).toBe(200)
  expect(model.body).toMatchObject({ id: session.id, model: 'opus' })
  const effort = await svc.put(`/v1/sessions/${session.id}/effort`, { effort: 'high' })
  expect(effort.status).toBe(200)
  expect(effort.body).toMatchObject({ model: 'opus', effort: 'high' })

  expect(configSet(agentState).map((c) => [c.configId, c.value])).toEqual([['model', 'opus'], ['effort', 'high']])
  expect(await turn(svc, session.id, 'model')).toContainEqual(said('model opus effort high'))
})

test('a model without effort levels leaves the session without an effort, and the modes follow the model', async () => {
  const { svc } = await boot({ agentEnv: { FAKE_AGENT_MODE: 'auto' } })
  const session = await withModels(svc, (await newSession(svc, await primaryWorktree(svc))).id)
  await svc.put(`/v1/sessions/${session.id}/effort`, { effort: 'max' })

  const res = await svc.put(`/v1/sessions/${session.id}/model`, { model: 'haiku' })
  expect(res.status).toBe(200)
  const after = (await sessionNamed(svc, session.id))!
  expect(after.model).toBe('haiku')
  expect(after.effort).toBeUndefined()
  expect(after.efforts).toBeUndefined()
  expect(after.mode).toBe('default')
  expect(after.modes!.map((m) => m.id)).not.toContain('auto')
  expect((await svc.put(`/v1/sessions/${session.id}/effort`, { effort: 'high' })).status).toBe(400)
})

test('a model or effort the session doesn’t offer is refused', async () => {
  const { svc } = await boot()
  const session = await withModels(svc, (await newSession(svc, await primaryWorktree(svc))).id)
  expect((await svc.put(`/v1/sessions/${session.id}/model`, { model: 'gpt-9' })).status).toBe(400)
  expect((await svc.put(`/v1/sessions/${session.id}/effort`, { effort: 'ludicrous' })).status).toBe(400)
  expect(await sessionNamed(svc, session.id)).toMatchObject({ model: 'default', effort: 'default' })
})

test('the chosen model and effort come back when the session resumes after a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-models-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot({ dataDir, agentState })
  const session = await withModels(first.svc, (await newSession(first.svc, await primaryWorktree(first.svc))).id)
  await first.svc.put(`/v1/sessions/${session.id}/model`, { model: 'opus' })
  await first.svc.put(`/v1/sessions/${session.id}/effort`, { effort: 'low' })
  await first.svc.service.close()

  const second = await boot({ dataDir, agentState })
  expect(await sessionNamed(second.svc, session.id)).toMatchObject({ model: 'opus', effort: 'low' })
  expect(await turn(second.svc, session.id, 'model')).toContainEqual(said('model opus effort low'))
  expect(configSet(agentState).map((c) => [c.configId, c.value])).toEqual([['model', 'opus'], ['effort', 'low'], ['model', 'opus'], ['effort', 'low']])
})

test('a model the agent moves to itself updates the session', async () => {
  const { svc } = await boot()
  const session = await withModels(svc, (await newSession(svc, await primaryWorktree(svc))).id)
  const events = await turn(svc, session.id, 'switchmodel opus')
  expect((await sessionNamed(svc, session.id))?.model).toBe('opus')
  expect(events.some((e) => e.type === 'session_config')).toBe(false)
})

test('a workflow step’s session keeps the model and effort Claude runs it with, and can’t change them', async () => {
  const { svc, agents, agentState } = await boot()
  const { sessionId } = await agents.executeTurn({
    worktreeId: (await primaryWorktree(svc)).id, prompt: 'model', title: 'Plan', origin: { kind: 'workflow', runId: 'run-1', stepId: 'plan' }, signal: new AbortController().signal,
  })
  await withModels(svc, sessionId)
  expect((await svc.put(`/v1/sessions/${sessionId}/model`, { model: 'opus' })).status).toBe(409)
  expect((await svc.put(`/v1/sessions/${sessionId}/effort`, { effort: 'high' })).status).toBe(409)
  expect(configSet(agentState)).toEqual([])
})
