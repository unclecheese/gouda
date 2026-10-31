import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { agentProcesses, alive, bootWithAgents, newSession, primaryWorktree, sessionStarts, turn } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const sessionOf = async (sessionId: string) => ((await svc!.get('/v1/sessions')).body as Session[]).find((s) => s.id === sessionId)!
const share = (sessionId: string, enabled: boolean) => svc!.put(`/v1/sessions/${sessionId}/remote`, { enabled })
const remoteCalls = (agentState: string) =>
  readFileSync(join(agentState, 'remote.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
const running = async (agentState: string, sessionId: string) => {
  const { acpSessionId } = await sessionOf(sessionId)
  return agentProcesses(agentState).some((p) => p.sessionId === acpSessionId && alive(p.pid))
}

test('Remote Control shares a session to claude.ai, keeps its Claude running while idle, and stops sharing it', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 150 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'title Fix the login')
  expect(sessionStarts(agentState)[0]!.meta).toMatchObject({ claudeCode: { emitRawSDKMessages: expect.arrayContaining([{ type: 'system', subtype: 'bridge_state' }]) } })
  const events = await svc.events()

  const shared = await share(session.id, true)
  expect(shared.status, JSON.stringify(shared.body)).toBe(200)
  const { acpSessionId } = await sessionOf(session.id)
  expect((shared.body as Session).remote).toEqual({ url: `https://claude.ai/code/session_${acpSessionId}`, state: 'connecting' })
  expect(remoteCalls(agentState)).toEqual([{ sessionId: acpSessionId, enabled: true, name: 'Fix the login' }])
  await events.next((m) => m.channel === 'agents:session' && (m.payload as Session).remote?.state === 'connected')
  events.close()

  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(await running(agentState, session.id)).toBe(true)
  await turn(svc, session.id, 'bridge reconnecting')
  await waitFor(async () => (await sessionOf(session.id)).remote?.state === 'reconnecting')

  const unshared = await share(session.id, false)
  expect(unshared.status).toBe(200)
  expect((unshared.body as Session).remote).toBeUndefined()
  expect(remoteCalls(agentState).at(-1)).toEqual({ sessionId: acpSessionId, enabled: false })
  await waitFor(async () => !(await running(agentState, session.id)))
})

test('turning Remote Control on starts Claude for a session that isn’t running, and Claude stopping ends the sharing', async () => {
  let agentState: string
  ;({ svc, agentState } = await bootWithAgents({ idleMs: 100 }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await waitFor(async () => (await sessionOf(session.id)).acpSessionId != null && !(await running(agentState, session.id)))

  expect((await share(session.id, true)).status).toBe(200)
  expect(await running(agentState, session.id)).toBe(true)
  expect(sessionStarts(agentState).map((start) => start.method)).toEqual(['new', 'load'])

  expect((await svc.post(`/v1/sessions/${session.id}/close`)).status).toBe(200)
  expect((await sessionOf(session.id)).remote).toBeUndefined()
  expect((await share(session.id, true)).status).toBe(409)
})

test('an adapter without Remote Control, or an account Claude won’t share from, says so and leaves the session unshared', async () => {
  for (const [remote, status, message] of [
    ['missing', 409, 'This Claude’s adapter can’t share sessions with Remote Control.'],
    ['fail', 502, /^Remote Control didn’t start\. .*Remote Control needs a claude\.ai subscription\./],
  ] as const) {
    ;({ svc } = await bootWithAgents({ agentEnv: { FAKE_AGENT_REMOTE: remote } }))
    const session = await newSession(svc, await primaryWorktree(svc))
    const refused = await share(session.id, true)
    expect(refused.status, remote).toBe(status)
    expect((refused.body as { message: string }).message).toMatch(message)
    expect((await sessionOf(session.id)).remote).toBeUndefined()
    await svc.close()
    svc = undefined
  }
})
