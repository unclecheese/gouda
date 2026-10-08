import { expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { WorkflowNotice } from '../src/contract.ts'
import { boot, flow, runIs, scripted, statuses } from './support.ts'

const gate = (id: string, name: string, after?: string[]) => `
[[steps]]
id = "${id}"
name = "${name}"
kind = "gate-human"
${after ? `after = ${JSON.stringify(after)}\n` : ''}`

const after = (ids: string[]) => `after = ${JSON.stringify(ids)}`

const started = (log: string[]) => log.map((line) => line.split(' ')[1])

const notices = (events: { received: { channel: string; payload: unknown }[] }) =>
  events.received.filter((m) => m.channel === 'workflows:notice').map((m) => m.payload as WorkflowNotice)

const answer = (svc: TestService, runId: string, stepId: string, approved: boolean) => svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId, approved })

const SHIP = flow('Ship', `${scripted('build', 'say = "built"')}${gate('ok', 'Approve the release')}${scripted('deploy', 'say = "deployed"')}`)

test('a gate parks the run as needing you, and approving it carries the run on', async () => {
  const { svc, worktree, log, write, start, until } = await boot()
  write('ship', SHIP)
  const events = await svc.events()

  const runId = await start('repo:ship')
  const gated = await until(runId, runIs('gated'))
  expect(statuses(gated)).toEqual([['build', 'done'], ['ok', 'waiting-gate'], ['deploy', 'pending']])
  expect(started(log)).toEqual(['build'])

  const approved = await answer(svc, runId, 'ok', true)
  expect(approved.status).toBe(200)
  const run = await until(runId, runIs('done'))
  expect(statuses(run)).toEqual([['build', 'done'], ['ok', 'done'], ['deploy', 'done']])
  expect(run.steps[1]!.result).toEqual({ approved: true })
  expect(started(log)).toEqual(['build', 'deploy'])

  await waitFor(async () => notices(events).some((notice) => notice.kind === 'run-done'))
  events.close()
  expect(events.received.filter((m) => m.channel === 'workflows:run-changed').map((m) => (m.payload as { status: string }).status))
    .toEqual(['running', 'gated', 'running', 'done'])
  expect(notices(events)).toEqual([
    { worktreeId: worktree.id, runId, stepId: 'ok', kind: 'gate', message: 'Ship needs you: Approve the release' },
    { worktreeId: worktree.id, runId, kind: 'run-done', message: 'Ship finished' },
  ])
})

test('rejecting a gate fails the run, and the steps after it never start', async () => {
  const { svc, worktree, log, write, start, until } = await boot()
  write('ship', SHIP)
  const events = await svc.events()

  const runId = await start('repo:ship')
  await until(runId, runIs('gated'))
  expect((await answer(svc, runId, 'ok', false)).status).toBe(200)

  const run = await until(runId, runIs('failed'))
  expect(run.error).toBe("Gate 'Approve the release' rejected.")
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([
    ['build', 'done', null],
    ['ok', 'failed', 'Rejected at the human gate.'],
    ['deploy', 'pending', null],
  ])
  expect(started(log)).toEqual(['build'])
  const failed = await events.next((m) => m.channel === 'workflows:notice' && (m.payload as WorkflowNotice).kind === 'run-failed')
  expect(failed.payload).toEqual({ worktreeId: worktree.id, runId, kind: 'run-failed', message: 'Ship failed' })
  events.close()
})

test('a gate answered twice is refused, and so is an answer for no gate', async () => {
  const { svc, write, start, until } = await boot()
  write('ship', SHIP)

  const runId = await start('repo:ship')
  await until(runId, runIs('gated'))
  expect((await answer(svc, runId, 'ok', true)).status).toBe(200)
  expect(await answer(svc, runId, 'ok', true)).toEqual({ status: 409, body: { error: 'gate_resolved', message: 'This gate was already answered.' } })
  expect((await answer(svc, runId, 'ok', false)).status).toBe(409)
  expect((await answer(svc, runId, 'build', true)).status).toBe(409)
  await until(runId, runIs('done'))

  expect((await answer(svc, runId, 'nope', true)).status).toBe(404)
  expect((await answer(svc, 'nope', 'ok', true)).status).toBe(404)
  expect((await svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId: 'ok' })).body).toMatchObject({ error: 'invalid_body' })
})

test('two gates side by side keep the run needing you until both are answered', async () => {
  const { svc, write, start, read, until } = await boot()
  write('pair', flow('Pair', `${gate('left', 'Left', [])}${gate('right', 'Right', [])}${scripted('join', 'say = "joined"', after(['left', 'right']))}`))

  const runId = await start('repo:pair')
  await waitFor(async () => statuses(await read(runId)).filter(([, status]) => status === 'waiting-gate').length === 2)
  await answer(svc, runId, 'left', true)
  const half = await read(runId)
  expect(half.status).toBe('gated')
  expect(statuses(half)).toEqual([['left', 'done'], ['right', 'waiting-gate'], ['join', 'pending']])

  await answer(svc, runId, 'right', true)
  expect(statuses(await until(runId, runIs('done')))).toEqual([['left', 'done'], ['right', 'done'], ['join', 'done']])
})

test('an autonomous workflow passes its gates through without asking', async () => {
  const { svc, log, write, start, until } = await boot()
  write('auto', SHIP.replace('name = "Ship"', 'name = "Ship"\nposture = "autonomous"'))
  const events = await svc.events()

  const runId = await start('repo:auto')
  const run = await until(runId, runIs('done'))
  expect(run.posture).toBe('autonomous')
  expect(statuses(run)).toEqual([['build', 'done'], ['ok', 'done'], ['deploy', 'done']])
  expect(run.steps[1]!.result).toEqual({ approved: 'autonomous' })
  expect(started(log)).toEqual(['build', 'deploy'])

  await waitFor(async () => notices(events).length > 0)
  events.close()
  const runStatuses = events.received.filter((m) => m.channel === 'workflows:run-changed').map((m) => (m.payload as { status: string }).status)
  expect(runStatuses).not.toContain('gated')
  expect(notices(events).map((notice) => notice.kind)).toEqual(['run-done'])
})

test('a run that fails or stops at a limit says so', async () => {
  const { svc, write, start, until } = await boot()
  write('broken', flow('Broken', scripted('a', 'fail = "no"')))
  write('railed', flow('Railed', scripted('a', 'rail = "too long"')))
  const events = await svc.events()

  await until(await start('repo:broken'), runIs('failed'))
  await until(await start('repo:railed'), runIs('safety-rail'))
  await waitFor(async () => notices(events).length === 2)
  events.close()
  expect(notices(events).map((notice) => [notice.kind, notice.message])).toEqual([
    ['run-failed', 'Broken failed'],
    ['run-failed', 'Railed stopped at a limit'],
  ])
})
