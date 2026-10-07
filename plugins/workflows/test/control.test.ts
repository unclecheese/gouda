import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import type { Project } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { WorkflowStore } from '../src/server/store.ts'
import { boot, flow, runHelpers, runIs, scripted, statuses, stepIs, tempFolder } from './support.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

test('cancelling a live run aborts its in-flight steps and settles it cancelled', async () => {
  const { svc, log, write, start, read, until } = await boot()
  const id = write('slow', flow('slow', `${scripted('a', 'hang = true', 'after = []')}${scripted('b', 'hang = true', 'after = []')}${scripted('c', 'say = "never"', 'after = ["a", "b"]')}`))
  const runId = await start(id)
  await until(runId, (run) => stepIs('a', 'running')(run) && stepIs('b', 'running')(run))
  const events = await svc.events()

  expect(await svc.post(`/v1/workflow-runs/${runId}/cancel`)).toEqual({ status: 200, body: { ok: true } })

  const run = await until(runId, runIs('cancelled'))
  expect(run.error).toBe('Run cancelled.')
  expect(statuses(run)).toEqual([['a', 'cancelled'], ['b', 'cancelled'], ['c', 'cancelled']])
  await waitFor(async () => log.includes('aborted a') && log.includes('aborted b'))
  expect(log).not.toContain('start c')
  expect(events.received.filter((m) => m.channel === 'workflows:run-changed').map((m) => (m.payload as { status: string }).status)).toEqual(['cancelling', 'cancelled'])
  events.close()

  // A settled run stays as it is.
  expect(await svc.post(`/v1/workflow-runs/${runId}/cancel`)).toEqual({ status: 200, body: { ok: true } })
  expect((await read(runId)).status).toBe('cancelled')
  expect((await svc.post('/v1/workflow-runs/nope/cancel')).status).toBe(404)
})

test('stopping a running step fails it alone, which halts the run, and a retry runs it again', async () => {
  const { svc, log, write, start, until } = await boot()
  const id = write('stuck', flow('stuck', `${scripted('a', 'say = "fine"')}${scripted('b', 'hang = true')}${scripted('c', 'say = "never"')}`))
  const runId = await start(id)
  await until(runId, stepIs('b', 'running'))

  expect((await svc.post(`/v1/workflow-runs/${runId}/kill`, {})).status).toBe(400)
  expect((await svc.post(`/v1/workflow-runs/${runId}/kill`, { stepId: 'nope' })).status).toBe(404)
  expect(await svc.post(`/v1/workflow-runs/${runId}/kill`, { stepId: 'b' })).toEqual({ status: 200, body: { ok: true } })

  const run = await until(runId, runIs('failed'))
  expect(run.error).toBe("Step 'Step b': Stopped.")
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([['a', 'done', null], ['b', 'failed', 'Stopped.'], ['c', 'pending', null]])
  await waitFor(async () => log.includes('aborted b'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect((await until(runId, runIs('failed'))).steps[1]!.status).toBe('failed')
  expect(log).not.toContain('start c')

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b' })).toEqual({ status: 200, body: { ok: true } })
  await until(runId, (current) => current.status === 'running' && stepIs('b', 'running')(current))
  expect(log.filter((line) => line.startsWith('start b'))).toHaveLength(2)
})

test('retrying a failed step runs it again and the run carries on from there', async () => {
  const { svc, log, write, start, read, until } = await boot()
  const id = write('flaky', flow('flaky', `${scripted('a', 'say = "one"')}${scripted('b', 'failFirst = true\nsay = "two"')}${scripted('c', 'say = "three"')}`))
  const runId = await start(id)
  const failed = await until(runId, runIs('failed'))
  expect(statuses(failed)).toEqual([['a', 'done'], ['b', 'failed'], ['c', 'pending']])

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a' })).toEqual({
    status: 409, body: { error: 'not_retryable', message: 'Select a failed step to retry; this step is done.' },
  })
  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'nope' })).status).toBe(404)
  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, {})).status).toBe(400)
  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b', prompt: 5 })).status).toBe(400)
  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b', prompt: '  ' })).status).toBe(400)
  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b', prompt: 'try harder' })).toEqual({
    status: 409, body: { error: 'not_retryable', message: 'Only a step that runs an agent takes an edited prompt.' },
  })
  expect(statuses(await read(runId))).toEqual([['a', 'done'], ['b', 'failed'], ['c', 'pending']])
  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b' })).toEqual({ status: 200, body: { ok: true } })

  const run = await until(runId, runIs('done'))
  expect(run.error).toBeNull()
  expect(run.steps.map((s) => [s.stepId, s.status, s.result, s.error])).toEqual([['a', 'done', 'one', null], ['b', 'done', 'two', null], ['c', 'done', 'three', null]])
  expect(log).toEqual(['start a', 'start b after a=one', 'start b after a=one', 'start c after b=two'])

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b' })).toEqual({
    status: 409, body: { error: 'not_retryable', message: 'A done run cannot be retried.' },
  })
})

test('a retry brings back the work the failure interrupted', async () => {
  const { svc, log, write, start, until } = await boot()
  const id = write('pair', flow('pair', `${scripted('slow', 'hang = true', 'after = []')}${scripted('flaky', 'failFirst = true', 'after = []')}`))
  const runId = await start(id)
  const failed = await until(runId, runIs('failed'))
  expect(statuses(failed)).toEqual([['slow', 'cancelled'], ['flaky', 'failed']])

  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'flaky' })).status).toBe(200)
  const retried = await until(runId, (run) => stepIs('flaky', 'done')(run) && stepIs('slow', 'running')(run))
  expect(retried.status).toBe('running')
  expect(log.filter((line) => line === 'start slow')).toHaveLength(2)
})

test('restarting the service re-queues the steps that were running and carries the run on', async () => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  const runId = await first.start(first.write('resume', flow('resume', `${scripted('a', 'say = "one"')}${scripted('b', 'hang = true')}${scripted('c', 'say = "three"')}`)))
  await first.until(runId, stepIs('b', 'running'))
  await first.svc.close()
  expect(first.log).toEqual(['start a', 'start b after a=one', 'aborted b'])

  // The step that hung last time answers this time.
  const second = await boot({ dataDir, home: first.home, hangs: false })
  const run = await second.until(runId, runIs('done'))
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([['a', 'done', null], ['b', 'done', null], ['c', 'done', null]])
  expect(second.log).toEqual(['start b after a=one', 'start c after b='])
})

const restartWith = async (sql: string, ...params: (string | number)[]) => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  const runId = await first.start(first.write('halfway', flow('halfway', `${scripted('a', 'hang = true')}${scripted('b', 'say = "never"')}`)))
  await first.until(runId, stepIs('a', 'running'))
  await first.svc.close()
  const db = new DatabaseSync(join(dataDir, 'workflows.sqlite'))
  db.prepare(sql).run(...params, runId)
  db.close()
  return { runId, second: await boot({ dataDir, home: first.home }) }
}

test('a run whose deadline passed while the service was stopped stops at its limit', async () => {
  const { runId, second } = await restartWith('UPDATE workflow_runs SET deadline_at = ? WHERE id = ?', Date.now() - 1_000)
  const run = await second.until(runId, runIs('safety-rail'))
  expect(run.error).toBe('Safety rail: workflow deadline exhausted before restart recovery.')
  expect(statuses(run)).toEqual([['a', 'cancelled'], ['b', 'pending']])
  expect(second.log).toEqual([])
})

test('a run left cancelling finishes cancelling when the service starts', async () => {
  const { runId, second } = await restartWith("UPDATE workflow_runs SET status = 'cancelling', error = 'Run cancelled.' WHERE id = ?")
  const run = await second.until(runId, runIs('cancelled'))
  expect(run.error).toBe('Run cancelled.')
  expect(statuses(run)).toEqual([['a', 'cancelled'], ['b', 'cancelled']])
  expect(second.log).toEqual([])
})

test('archiving a worktree cancels its live runs and keeps them; deleting it removes them', async () => {
  const { svc, log, worktree, write, start, read, until } = await boot()
  const project = ((await svc.get('/v1/projects')).body as Project[]).find((candidate) => candidate.id === worktree.projectId)!
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const there = runHelpers(svc, feature)
  const done = await there.start(there.write('short', flow('short', scripted('a', 'say = "ok"'))))
  await until(done, runIs('done'))
  const live = await there.start(there.write('long', flow('long', scripted('a', 'hang = true'))))
  await until(live, stepIs('a', 'running'))
  const elsewhere = await start(write('long', flow('long', scripted('a', 'hang = true'))))
  await until(elsewhere, stepIs('a', 'running'))

  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`, { force: true })).status).toBe(200)
  const cancelled = await read(live)
  expect(cancelled).toMatchObject({ status: 'cancelled', error: 'The worktree was archived.' })
  expect(statuses(cancelled)).toEqual([['a', 'cancelled']])
  expect(log.filter((line) => line === 'aborted a')).toHaveLength(1)
  expect((await read(done)).status).toBe('done')
  expect((await read(elsewhere)).status).toBe('running')
  expect(((await svc.get(`/v1/worktrees/${feature.id}/workflow-runs`)).body as unknown[]).length).toBe(2)

  expect((await svc.del(`/v1/worktrees/${feature.id}`)).status).toBeLessThan(300)
  expect((await svc.get(`/v1/workflow-runs/${live}`)).status).toBe(404)
  expect((await svc.get(`/v1/workflow-runs/${done}`)).status).toBe(404)
  expect(((await svc.get('/v1/workflow-runs')).body as Array<{ id: string }>).map((run) => run.id)).toEqual([elsewhere])
  expect((await svc.get('/v1/workflow-runs/worktrees')).body).toEqual([worktree.id])
})

test('a run waiting at a gate is still waiting after a restart, and the answer carries it on', async () => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  const runId = await first.start(first.write('gated', flow('gated', `[[steps]]\nid = "ok"\nname = "Check"\nkind = "gate-human"\n${scripted('a', 'say = "after"')}`)))
  await first.until(runId, runIs('gated'))
  await first.svc.close()

  const second = await boot({ dataDir, home: first.home })
  expect(statuses(await second.read(runId))).toEqual([['ok', 'waiting-gate'], ['a', 'pending']])
  expect((await second.svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId: 'ok', approved: true })).status).toBe(200)
  const run = await second.until(runId, runIs('done'))
  expect(statuses(run)).toEqual([['ok', 'done'], ['a', 'done']])
})

test('a restart sweep that fails is logged, and runs can still be started', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const { runId, second } = await restartWith("UPDATE workflow_runs SET def_json = '{' WHERE id = ?")
  await waitFor(async () => error.mock.calls.length > 0)

  const fresh = await second.start(second.write('fresh', flow('fresh', scripted('a', 'say = "ok"'))))
  expect((await second.until(fresh, runIs('done'))).steps[0]!.result).toBe('ok')
  expect(runId).not.toBe(fresh)
})

test('a step whose start can’t be written fails, rather than leaving the run hanging', async () => {
  const { write, start, until } = await boot()
  const updateStep = WorkflowStore.prototype.updateStep
  vi.spyOn(WorkflowStore.prototype, 'updateStep').mockImplementationOnce(function (this: WorkflowStore, id, patch, expected) {
    if (patch.status === 'running') throw new Error('disk full')
    return updateStep.call(this, id, patch, expected)
  })

  const run = await until(await start(write('full', flow('full', scripted('a', 'say = "never"')))), runIs('failed'))
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([['a', 'failed', 'disk full']])
})

test('a deadline that can’t be written is logged rather than left unhandled', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const { write, start, until } = await boot()
    const updateRun = WorkflowStore.prototype.updateRun
    vi.spyOn(WorkflowStore.prototype, 'updateRun').mockImplementation(function (this: WorkflowStore, id, patch) {
      if (patch.status === 'safety-rail') throw new Error('disk full')
      return updateRun.call(this, id, patch)
    })
    const runId = await start(write('late', flow('late', `max_wall_time_ms = 50\n${scripted('a', 'hang = true')}`)))
    await until(runId, stepIs('a', 'running'))
    await waitFor(async () => error.mock.calls.some(([logged]) => (logged as Error)?.message === 'disk full'))
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
