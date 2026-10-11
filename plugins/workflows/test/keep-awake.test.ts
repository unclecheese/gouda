import { expect, test } from 'vitest'
import { fakeKeepAwake, waitFor } from '@gouda/server/test/helpers.ts'
import { boot, flow, runIs, scripted, stepIs, tempFolder } from './support.ts'

const hanging = flow('slow', scripted('a', 'hang = true'))

test('holds the Mac awake while a run is live, with one caffeinate however many runs, and lets go when the last finishes', async () => {
  const keepAwake = fakeKeepAwake()
  const { svc, write, start, until } = await boot({ keepAwake: keepAwake.spawn })
  const id = write('slow', hanging)
  expect(keepAwake.spawned).toEqual([])

  const first = await start(id)
  await until(first, stepIs('a', 'running'))
  expect(keepAwake.spawned).toEqual([{ argv: ['caffeinate', '-i', '-w', String(process.pid)], killed: false }])
  const second = await start(id)
  await until(second, stepIs('a', 'running'))
  expect(keepAwake.spawned).toHaveLength(1)

  await svc.post(`/v1/workflow-runs/${first}/cancel`)
  await until(first, runIs('cancelled'))
  expect(keepAwake.holding()).toBe(1)
  await svc.post(`/v1/workflow-runs/${second}/cancel`)
  await until(second, runIs('cancelled'))
  expect(keepAwake.spawned).toEqual([expect.objectContaining({ killed: true })])
})

test('lets go when the service closes mid-run', async () => {
  const keepAwake = fakeKeepAwake()
  const { svc, write, start, until } = await boot({ keepAwake: keepAwake.spawn })
  await until(await start(write('slow', hanging)), stepIs('a', 'running'))
  expect(keepAwake.holding()).toBe(1)
  await svc.service.close()
  expect(keepAwake.spawned).toEqual([expect.objectContaining({ killed: true })])
})

test('the setting turns it off, even mid-run, and back on', async () => {
  const keepAwake = fakeKeepAwake()
  const { svc, write, start, until } = await boot({ keepAwake: keepAwake.spawn })
  const id = write('slow', hanging)
  expect((await svc.patch('/v1/settings', { keepAwake: false })).body.keepAwake).toBe(false)
  const runId = await start(id)
  await until(runId, stepIs('a', 'running'))
  expect(keepAwake.spawned).toEqual([])

  await svc.patch('/v1/settings', { keepAwake: true })
  expect(keepAwake.holding()).toBe(1)
  await svc.patch('/v1/settings', { keepAwake: false })
  expect(keepAwake.holding()).toBe(0)
  await svc.patch('/v1/settings', { keepAwake: null })
  expect(keepAwake.holding()).toBe(1)
  expect(keepAwake.spawned).toHaveLength(2)
})

test('a run already live when the service starts holds it awake', async () => {
  const keepAwake = fakeKeepAwake()
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  const runId = await first.start(first.write('slow', hanging))
  await first.until(runId, stepIs('a', 'running'))
  await first.svc.service.close()
  const second = await boot({ dataDir, home: first.home, keepAwake: keepAwake.spawn })
  await waitFor(async () => keepAwake.holding() === 1)
  await second.svc.post(`/v1/workflow-runs/${runId}/cancel`)
  await second.until(runId, runIs('cancelled'))
  expect(keepAwake.holding()).toBe(0)
})

test('a run waiting on a person at a gate lets the Mac sleep, and holds it awake again once answered', async () => {
  const keepAwake = fakeKeepAwake()
  const { svc, write, start, until } = await boot({ keepAwake: keepAwake.spawn })
  const id = write('approve', flow('Approve', `[[steps]]\nid = "ok"\nname = "Approve"\nkind = "gate-human"\n${scripted('a', 'hang = true')}`))

  const runId = await start(id)
  await until(runId, runIs('gated'))
  expect(keepAwake.holding()).toBe(0)

  await svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId: 'ok', approved: true })
  await until(runId, stepIs('a', 'running'))
  expect(keepAwake.holding()).toBe(1)
  await svc.post(`/v1/workflow-runs/${runId}/cancel`)
  await until(runId, runIs('cancelled'))
})
