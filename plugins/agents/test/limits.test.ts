import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { TestService } from '@gouda/server/testkit'
import type { PlanLimit } from '../src/contract/limits.ts'
import { bootWithAgents, newSession, primaryWorktree, transcript, turn } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(dataDir?: string) {
  const { svc } = await bootWithAgents({ dataDir })
  running.push(svc)
  return svc
}

const limits = async (svc: TestService) => (await svc.get('/v1/usage/limits')).body as PlanLimit[]

test('plan limits reported by Claude are kept and published, not written to the transcript', async () => {
  const svc = await boot()
  expect(await limits(svc)).toEqual([])
  const session = await newSession(svc, await primaryWorktree(svc))
  const stream = await svc.events()
  await turn(svc, session.id, 'limit allowed_warning 0.42')
  const expected = { window: 'five_hour', status: 'allowed_warning', utilization: 42, resetsAt: 1_900_000_000_000, at: expect.any(Number) }
  expect(await limits(svc)).toEqual([expected])
  await stream.next((m) => m.channel === 'agents:limits')
  expect((await transcript(svc, session.id)).some((e) => (e.type as string) === 'plan_limit')).toBe(false)
  stream.close()
})

test('a reading without utilization keeps the last one for the same window', async () => {
  const svc = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'limit allowed 0.3')
  await turn(svc, session.id, 'limit allowed')
  expect((await limits(svc))[0]).toMatchObject({ utilization: 30, status: 'allowed' })
})

test('plan limits survive a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-limits-'))
  const first = await boot(dataDir)
  await turn(first, (await newSession(first, await primaryWorktree(first))).id, 'limit rejected 1')
  await first.service.close()
  expect((await limits(await boot(dataDir)))[0]).toMatchObject({ status: 'rejected', utilization: 100 })
})
