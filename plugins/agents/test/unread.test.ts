import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithAgents, newSession, primaryWorktree, transcript, turn } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const sessions = async () => (await svc!.get('/v1/sessions')).body as Session[]
const unread = async (id: string) => (await sessions()).find((s) => s.id === id)?.unread === true

test('a session is unread from the end of a turn until it’s seen, which says so to the app', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  expect(session.unread).toBeUndefined()
  await turn(svc, session.id, 'echo hi')
  await waitFor(() => unread(session.id))

  const stream = await svc.events()
  expect((await svc.post(`/v1/sessions/${session.id}/seen`)).body).not.toHaveProperty('unread')
  const published = await stream.next((m) => m.channel === 'agents:session' && (m.payload as Session).id === session.id)
  expect(published.payload).not.toHaveProperty('unread')
  stream.close()
  expect(await unread(session.id)).toBe(false)

  await turn(svc, session.id, 'echo again')
  await waitFor(() => unread(session.id))
})

test('a workflow step’s session is never unread, as its run reports on it', async () => {
  const { svc: booted, agents } = await bootWithAgents()
  svc = booted
  const worktree = await primaryWorktree(svc)
  await agents.executeTurn({
    worktreeId: worktree.id, prompt: 'echo hi', title: 'Plan', origin: { kind: 'workflow', runId: 'run-1', stepId: 'plan' }, signal: new AbortController().signal,
  })
  expect((await sessions()).map((s) => s.unread === true)).toEqual([false])
})

test('seeing a session that isn’t there is a 404', async () => {
  ;({ svc } = await bootWithAgents())
  expect((await svc.post('/v1/sessions/nope/seen')).status).toBe(404)
})

test('Claude can call the user’s attention to its worktree by marking its session unread, even as a workflow step, until it’s seen', async () => {
  const { svc: booted, agents } = await bootWithAgents()
  svc = booted
  const worktree = await primaryWorktree(svc)
  const stream = await svc.events()
  const { sessionId } = await agents.executeTurn({
    worktreeId: worktree.id, prompt: 'mcp:mark_unread {}', title: 'Review', origin: { kind: 'workflow', runId: 'run-1', stepId: 'review' }, signal: new AbortController().signal,
  })

  await stream.next((m) => m.channel === 'agents:session' && (m.payload as Session).id === sessionId && (m.payload as Session).unread === true)
  stream.close()
  const call = (await transcript(svc, sessionId)).flatMap((e) => (e.type === 'tool' ? [e.tool] : [])).at(-1)
  expect(call).toMatchObject({ status: 'completed', verb: 'marked', subject: 'worktree unread' })
  expect(await unread(sessionId)).toBe(true)

  await svc.post(`/v1/sessions/${sessionId}/seen`)
  expect(await unread(sessionId)).toBe(false)
})
