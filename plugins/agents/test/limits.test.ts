import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { TestService } from '@gouda/server/testkit'
import type { UsageReader, UsageReading } from '@gouda/server/claude.ts'
import type { PlanLimits } from '../src/contract/limits.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { bootWithAgents, newSession, primaryWorktree, transcript, turn } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot(dataDir?: string, usage: Pick<Parameters<typeof bootWithAgents>[0] & {}, 'readUsage' | 'usageTiming'> = {}) {
  const { svc } = await bootWithAgents({ dataDir, ...usage })
  running.push(svc)
  return svc
}

const planLimits = async (svc: TestService) => (await svc.get('/v1/usage/limits')).body as PlanLimits
const limits = async (svc: TestService) => (await planLimits(svc)).limits

/** Where the fake agent's in-turn readings say the five-hour window resets, as the API words it to the millisecond. */
const FIVE_HOUR_RESET = 1_900_000_000_420
const PLAN: UsageReading = {
  available: true,
  windows: [
    { window: 'five_hour', utilization: 42, resetsAt: FIVE_HOUR_RESET },
    { window: 'seven_day', utilization: 7, resetsAt: Date.parse('2030-01-07T00:00:00.000Z') },
  ],
}

/** A usage reader that answers each read from `replies` in turn, the last one again once they run out, counting its reads. */
function reader(...replies: Array<UsageReading | Error | 'hang'>) {
  const reads: AbortSignal[] = []
  const read: UsageReader = (signal) => {
    reads.push(signal)
    const reply = replies[Math.min(reads.length, replies.length) - 1]!
    if (reply === 'hang') return new Promise(() => {})
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply)
  }
  return { read, reads }
}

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

test('plan usage read from Claude is published as the plan limits', async () => {
  const { read } = reader(PLAN)
  const svc = await boot(undefined, { readUsage: read })

  await waitFor(async () => (await limits(svc)).length === 2)
  expect(await planLimits(svc)).toEqual({
    available: true,
    limits: [
      { window: 'five_hour', status: 'allowed', utilization: 42, resetsAt: FIVE_HOUR_RESET, at: expect.any(Number) },
      { window: 'seven_day', status: 'allowed', utilization: 7, resetsAt: Date.parse('2030-01-07T00:00:00.000Z'), at: expect.any(Number) },
    ],
  })
})

test('a reading Claude sends during a turn wins over the last read, keeping its figure for the same window', async () => {
  const { read } = reader(PLAN, 'hang')
  const svc = await boot(undefined, { readUsage: read })
  await waitFor(async () => (await limits(svc)).length === 2)

  await turn(svc, (await newSession(svc, await primaryWorktree(svc))).id, 'limit allowed_warning')

  expect((await limits(svc))[0]).toMatchObject({ window: 'five_hour', status: 'allowed_warning', utilization: 42 })
})

test('a turn’s near-limit status stays through later reads of the same window until one shows less used', async () => {
  const eased: UsageReading = { available: true, windows: [{ window: 'five_hour', utilization: 30, resetsAt: FIVE_HOUR_RESET }] }
  const { read, reads } = reader(PLAN, PLAN, eased)
  const svc = await boot(undefined, { readUsage: read, usageTiming: { gapMs: 0 } })
  await waitFor(async () => (await limits(svc)).length === 2)
  const session = await newSession(svc, await primaryWorktree(svc))

  await turn(svc, session.id, 'limit allowed_warning')
  await waitFor(async () => reads.length === 2)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect((await limits(svc))[0]).toMatchObject({ window: 'five_hour', status: 'allowed_warning', utilization: 42 })

  await turn(svc, session.id, 'echo again')
  await waitFor(async () => (await limits(svc))[0]?.utilization === 30)
  expect((await limits(svc))[0]).toMatchObject({ status: 'allowed' })
})

test('a turn’s limit-reached status goes once its window resets', async () => {
  const nextReset = FIVE_HOUR_RESET + 5 * 3_600_000
  const next: UsageReading = { available: true, windows: [{ window: 'five_hour', utilization: 42, resetsAt: nextReset }] }
  const { read, reads } = reader(PLAN, next)
  const svc = await boot(undefined, { readUsage: read, usageTiming: { gapMs: 0 } })
  await waitFor(async () => (await limits(svc)).length === 2)

  await turn(svc, (await newSession(svc, await primaryWorktree(svc))).id, 'limit rejected')
  await waitFor(async () => reads.length === 2)
  await waitFor(async () => (await limits(svc))[0]?.resetsAt === nextReset)
  expect((await limits(svc))[0]).toMatchObject({ status: 'allowed' })
})

test('a read that fails or times out leaves the last plan limits', async () => {
  const { read, reads } = reader(PLAN, new Error('Claude is down'), 'hang')
  const svc = await boot(undefined, { readUsage: read, usageTiming: { gapMs: 0, timeoutMs: 200 } })
  await waitFor(async () => (await limits(svc)).length === 2)
  const session = await newSession(svc, await primaryWorktree(svc))

  await turn(svc, session.id, 'echo one')
  await waitFor(async () => reads.length === 2)
  await turn(svc, session.id, 'echo two')
  await waitFor(async () => reads[2]?.aborted)

  expect(await planLimits(svc)).toMatchObject({ available: true, limits: [{ window: 'five_hour', utilization: 42 }, { window: 'seven_day', utilization: 7 }] })
})

test('no plan limits are published where they don’t apply', async () => {
  const { read } = reader({ available: false })
  const svc = await boot(undefined, { readUsage: read })
  await waitFor(async () => !(await planLimits(svc)).available)

  await turn(svc, (await newSession(svc, await primaryWorktree(svc))).id, 'limit allowed 0.3')

  expect(await planLimits(svc)).toEqual({ available: false, limits: [] })
})

test('reads after turns wait out the gap since the last one, and never overlap', async () => {
  let running = 0
  let most = 0
  const held: Array<() => void> = []
  const reads: number[] = []
  const read: UsageReader = async () => {
    reads.push(Date.now())
    most = Math.max(most, ++running)
    await new Promise<void>((resolve) => held.push(resolve))
    running--
    return PLAN
  }
  const svc = await boot(undefined, { readUsage: read, usageTiming: { gapMs: 500 } })
  const session = await newSession(svc, await primaryWorktree(svc))

  await turn(svc, session.id, 'echo one')
  await turn(svc, session.id, 'echo two')
  held.shift()!()
  await waitFor(async () => reads.length === 2)
  await turn(svc, session.id, 'echo three')
  await new Promise((resolve) => setTimeout(resolve, 800))
  held.shift()!()
  await waitFor(async () => reads.length === 3)
  await new Promise((resolve) => setTimeout(resolve, 800))

  expect(reads).toHaveLength(3)
  expect(reads[1]! - reads[0]!).toBeGreaterThanOrEqual(500)
  expect(reads[2]! - reads[1]!).toBeGreaterThanOrEqual(500)
  expect(most).toBe(1)
  held.splice(0).forEach((release) => release())
})

test('a read under way is stopped when the service closes', async () => {
  const { read, reads } = reader('hang')
  const svc = await boot(undefined, { readUsage: read })
  await waitFor(async () => reads.length === 1)

  await svc.close()
  running.splice(running.indexOf(svc), 1)

  expect(reads[0]!.aborted).toBe(true)
})
