import { afterEach, expect, test } from 'vitest'
import type { TestService } from '@gouda/server/testkit'
import type { SessionGlance } from '../src/contract/glance.ts'
import { bootWithAgents, newSession, primaryWorktree, prompt, turn, waitForState } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const glances = async () => (await svc!.get('/v1/sessions/glance')).body as SessionGlance[]
const glanceOf = async (sessionId: string) => (await glances()).find((glance) => glance.sessionId === sessionId)!

test('a session waiting on a permission says what it asks, with its options, and when its turn began', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'permission')
  await waitForState(svc, session.id, 'needs_input')

  const glance = await glanceOf(session.id)

  expect(glance.request).toMatchObject({ type: 'request', kind: 'permission', title: 'Run rm -rf build', options: [{ label: 'Allow' }, { label: 'Reject' }] })
  expect(glance.request!.at).toBeGreaterThanOrEqual(glance.turnAt!)
  expect(glance).toMatchObject({ endedAt: null, error: null })
})

test('a finished, unread turn says when it ended and how many files it changed, and a failed one why', async () => {
  ;({ svc } = await bootWithAgents())
  const worktree = await primaryWorktree(svc)
  const done = await newSession(svc, worktree)
  const failed = await newSession(svc, worktree)
  await turn(svc, done.id, 'tool')
  await prompt(svc, failed.id, 'fail')
  await waitForState(svc, failed.id, 'error')

  const finished = await glanceOf(done.id)
  expect(finished).toMatchObject({ files: 1, tool: null, request: null, error: null })
  expect(finished.endedAt).toBeGreaterThanOrEqual(finished.turnAt!)
  expect((await glanceOf(failed.id)).error).toBe('Internal error')
})

test('a quiet session says only when it was last active, and a closed one isn’t listed', async () => {
  ;({ svc } = await bootWithAgents())
  const worktree = await primaryWorktree(svc)
  const quiet = await newSession(svc, worktree)
  const closed = await newSession(svc, worktree)
  await turn(svc, quiet.id, 'echo hi')
  await svc.post(`/v1/sessions/${quiet.id}/seen`)
  await svc.post(`/v1/sessions/${closed.id}/close`)

  const listed = await glances()

  expect(listed.map((glance) => glance.sessionId)).toEqual([quiet.id])
  expect(listed[0]).toMatchObject({ turnAt: null, endedAt: null, tool: null, plan: null, request: null, error: null })
  expect(listed[0]!.activeAt).toBeGreaterThan(quiet.createdAt - 1)
})
