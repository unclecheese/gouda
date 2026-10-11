import { afterEach, expect, test } from 'vitest'
import { fakeKeepAwake } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithAgents, newSession, primaryWorktree, prompt, turn, waitForState } from './support.ts'

let svc: TestService
afterEach(async () => svc?.close())

test('holds the Mac awake while a Claude turn runs, and lets go when it ends', async () => {
  const keepAwake = fakeKeepAwake()
  ;({ svc } = await bootWithAgents({ keepAwake: keepAwake.spawn }))
  const session = await newSession(svc, await primaryWorktree(svc))
  expect(keepAwake.spawned).toEqual([])

  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  expect(keepAwake.spawned).toEqual([{ argv: ['caffeinate', '-i', '-w', String(process.pid)], killed: false }])
  await svc.post(`/v1/sessions/${session.id}/cancel`)
  await waitForState(svc, session.id, 'idle')
  expect(keepAwake.holding()).toBe(0)

  await turn(svc, session.id, 'echo hi')
  expect(keepAwake.spawned).toEqual([expect.objectContaining({ killed: true }), expect.objectContaining({ killed: true })])
})
