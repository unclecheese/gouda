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

/** Waits for Claude to have reported the session's permission modes, and returns the session then. */
const withModes = (svc: TestService, id: string) => waitFor(async () => {
  const session = await sessionNamed(svc, id)
  return session?.modes?.length ? session : null
})

/** The `session/set_mode` calls the fake agent took, in order. */
const modesSet = (agentState: string): { sessionId: string; modeId: string }[] => {
  const file = join(agentState, 'modes.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line))
}

const ALL_MODES = ['auto', 'default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']

test('a session carries the permission modes Claude offers it, and the one it runs in', async () => {
  const { svc } = await boot()
  const session = await withModes(svc, (await newSession(svc, await primaryWorktree(svc))).id)
  expect(session.mode).toBe('default')
  expect(session.modes!.map((m) => m.id)).toEqual(ALL_MODES)
  expect(session.modes![0]).toEqual({ id: 'auto', name: 'Auto', description: 'Use a model classifier to approve/deny permission prompts' })
})

test('changing the mode sets it on the live session', async () => {
  const { svc, agentState } = await boot()
  const session = await withModes(svc, (await newSession(svc, await primaryWorktree(svc))).id)

  const res = await svc.put(`/v1/sessions/${session.id}/mode`, { mode: 'plan' })
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ id: session.id, mode: 'plan' })
  expect(modesSet(agentState).map((m) => m.modeId)).toEqual(['plan'])
  expect(await turn(svc, session.id, 'mode')).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'mode plan' }))
  expect((await sessionNamed(svc, session.id))?.mode).toBe('plan')
})

test('a mode the session doesn’t offer is refused', async () => {
  const { svc } = await boot({ agentEnv: { FAKE_AGENT_NO_AUTO: '1' } })
  const session = await withModes(svc, (await newSession(svc, await primaryWorktree(svc))).id)
  expect((await svc.put(`/v1/sessions/${session.id}/mode`, { mode: 'auto' })).status).toBe(400)
  expect((await svc.put(`/v1/sessions/${session.id}/mode`, { mode: 'yolo' })).status).toBe(400)
  expect((await sessionNamed(svc, session.id))?.mode).toBe('default')
})

test('the chosen mode comes back when the session resumes after a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-modes-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot({ dataDir, agentState })
  const session = await withModes(first.svc, (await newSession(first.svc, await primaryWorktree(first.svc))).id)
  await first.svc.put(`/v1/sessions/${session.id}/mode`, { mode: 'acceptEdits' })
  await first.svc.service.close()

  const second = await boot({ dataDir, agentState })
  expect(await sessionNamed(second.svc, session.id)).toMatchObject({ mode: 'acceptEdits', modes: expect.arrayContaining([expect.objectContaining({ id: 'plan' })]) })
  expect(await turn(second.svc, session.id, 'mode')).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'mode acceptEdits' }))
  expect(modesSet(agentState).map((m) => m.modeId)).toEqual(['acceptEdits', 'acceptEdits'])
})

test('a mode the agent moves to itself updates the session', async () => {
  const { svc } = await boot()
  const session = await withModes(svc, (await newSession(svc, await primaryWorktree(svc))).id)
  const events = await turn(svc, session.id, 'switch plan')
  expect((await sessionNamed(svc, session.id))?.mode).toBe('plan')
  expect(events.some((e) => e.type === 'permission_mode')).toBe(false)
})

test('a new session starts in the mode chosen in Settings, or in Claude’s own default while none is', async () => {
  const { svc, agentState } = await boot({ agentEnv: { FAKE_AGENT_MODE: 'acceptEdits' } })
  const worktree = await primaryWorktree(svc)
  const before = await withModes(svc, (await newSession(svc, worktree)).id)
  expect(before.mode).toBe('acceptEdits')

  expect((await svc.patch('/v1/settings', { claudePermissionMode: 'plan' })).status).toBe(200)
  const chosen = await withModes(svc, (await newSession(svc, worktree)).id)
  expect(chosen.mode).toBe('plan')
  expect(await turn(svc, chosen.id, 'mode')).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'mode plan' }))

  await svc.patch('/v1/settings', { claudePermissionMode: null })
  const after = await withModes(svc, (await newSession(svc, worktree)).id)
  expect(after.mode).toBe('acceptEdits')
  expect(modesSet(agentState).map((m) => m.modeId)).toEqual(['plan'])
})

test('a Claude Code session picked up in Gouda keeps the mode Claude reports, whatever Settings chose', async () => {
  const { svc, agentState } = await boot({ agentEnv: { FAKE_AGENT_MODE: 'plan' }, claudeSessions: [{ id: 'ext-1', title: 'Fix the header', updatedAt: 1 }] })
  await svc.patch('/v1/settings', { claudePermissionMode: 'bypassPermissions' })
  const res = await svc.post(`/v1/worktrees/${(await primaryWorktree(svc)).id}/sessions`, { resume: 'ext-1' })
  const session = await withModes(svc, (res.body as Session).id)
  expect(session.mode).toBe('plan')
  expect(modesSet(agentState)).toEqual([])
})

test('a chosen mode Claude no longer offers says so, and the session shows the mode Claude runs it in', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-modes-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot({ dataDir, agentState })
  const session = await withModes(first.svc, (await newSession(first.svc, await primaryWorktree(first.svc))).id)
  await first.svc.put(`/v1/sessions/${session.id}/mode`, { mode: 'auto' })
  await first.svc.service.close()

  const second = await boot({ dataDir, agentState, agentEnv: { FAKE_AGENT_NO_AUTO: '1' } })
  const events = await turn(second.svc, session.id, 'mode')
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'mode default' }))
  expect(events).toContainEqual(expect.objectContaining({ type: 'diagnostic', level: 'warning', message: expect.stringContaining('Auto') }))
  expect((await sessionNamed(second.svc, session.id))?.mode).toBe('default')
})

test('a default the model doesn’t offer leaves the session in the mode Claude started it in', async () => {
  const { svc } = await boot({ agentEnv: { FAKE_AGENT_NO_AUTO: '1' } })
  await svc.patch('/v1/settings', { claudePermissionMode: 'auto' })
  const session = await withModes(svc, (await newSession(svc, await primaryWorktree(svc))).id)
  expect(session.mode).toBe('default')
})

test('the Settings default is one of Claude’s modes', async () => {
  const { svc } = await boot()
  expect((await svc.patch('/v1/settings', { claudePermissionMode: 'yolo' })).status).toBe(400)
  expect((await svc.patch('/v1/settings', { claudePermissionMode: 'plan' })).body.claudePermissionMode).toBe('plan')
  expect((await svc.patch('/v1/settings', { claudePermissionMode: '' })).body.claudePermissionMode).toBeNull()
  await svc.patch('/v1/settings', { claudePermissionMode: 'plan' })
  expect((await svc.patch('/v1/settings', { claudePermissionMode: null })).body.claudePermissionMode).toBeNull()
})

test('a workflow step’s session keeps the mode Claude runs it in, and can’t be changed', async () => {
  const { svc, agents, agentState } = await boot()
  const worktree = await primaryWorktree(svc)
  await svc.patch('/v1/settings', { claudePermissionMode: 'plan' })
  const { sessionId } = await agents.executeTurn({
    worktreeId: worktree.id, prompt: 'mode', title: 'Plan', origin: { kind: 'workflow', runId: 'run-1', stepId: 'plan' }, signal: new AbortController().signal,
  })
  const session = await withModes(svc, sessionId)
  expect(session.mode).toBe('default')
  expect((await svc.put(`/v1/sessions/${sessionId}/mode`, { mode: 'acceptEdits' })).status).toBe(409)
  expect(modesSet(agentState)).toEqual([])
})
