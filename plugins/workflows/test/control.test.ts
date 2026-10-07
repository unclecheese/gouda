import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { StepKindContribution, WorkflowRunDetail, WorkflowStepStatus } from '../src/contract.ts'
import { workflowsPlugin } from '../src/server/plugin.ts'

const running: TestService[] = []
const folders: string[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((svc) => svc.close()))
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

const tempFolder = (prefix: string) => {
  const folder = mkdtempSync(join(tmpdir(), prefix))
  folders.push(folder)
  return folder
}

/**
 * A kind that does what its `with` says: answer, fail, fail only its first attempt, or hang until it
 * is aborted. With `hangs` off, a step that would hang answers instead. It logs each start and each abort.
 */
function scriptedKind(log: string[], hangs = true): StepKindContribution {
  const attempts = new Map<string, number>()
  return {
    describe: {
      label: 'Scripted',
      description: 'Does what its with table says.',
      icon: 'check',
      fields: [
        { id: 'say', label: 'Say', type: 'text' },
        { id: 'fail', label: 'Fail', type: 'text' },
        { id: 'failFirst', label: 'Fail first', type: 'boolean' },
        { id: 'hang', label: 'Hang', type: 'boolean' },
      ],
      output: { description: 'What it said.' },
    },
    handler: async (ctx) => {
      const config = ctx.def.with as { say?: string; fail?: string; failFirst?: boolean; hang?: boolean }
      const attempt = (attempts.get(`${ctx.run.id}:${ctx.step.stepId}`) ?? 0) + 1
      attempts.set(`${ctx.run.id}:${ctx.step.stepId}`, attempt)
      log.push(`start ${ctx.step.stepId}`)
      if (config.hang && hangs) {
        await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }))
        log.push(`aborted ${ctx.step.stepId}`)
        return { status: 'cancelled', error: 'Step cancelled.' }
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (config.fail) return { status: 'failed', error: config.fail }
      if (config.failFirst && attempt === 1) return { status: 'failed', error: 'first try' }
      return { status: 'done', result: config.say ?? '' }
    },
  }
}

async function boot(options: { dataDir?: string; home?: string; hangs?: boolean } = {}) {
  const home = options.home ?? tempFolder('gouda-home-')
  const log: string[] = []
  const workflows = workflowsPlugin({ home })
  workflows.register('test:scripted', scriptedKind(log, options.hangs))
  const svc = await bootService({ plugins: [workflows], ...(options.dataDir ? { dataDir: options.dataDir } : {}) })
  running.push(svc)
  return { svc, home, log }
}

async function bootWithWorktree() {
  const booted = await boot()
  const project = await addProject(booted.svc, await initRepo())
  const worktree = ((await booted.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { ...booted, project, worktree }
}

const step = (id: string, settings: string, extra = '') => `
[[steps]]
id = "${id}"
name = "Step ${id}"
kind = "test:scripted"
${extra}
[steps.with]
${settings}
`

const write = (worktree: Worktree, file: string, steps: string) => {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), `format_version = 1\nname = "${file}"\n${steps}`)
  return `repo:${file}`
}

const start = async (svc: TestService, worktree: Worktree, workflowId: string) => {
  const res = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
  expect(res.status).toBe(201)
  return (res.body as WorkflowRunDetail).id
}

const read = async (svc: TestService, runId: string) => (await svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail

const until = (svc: TestService, runId: string, ready: (run: WorkflowRunDetail) => boolean) =>
  waitFor(async () => {
    const run = await read(svc, runId)
    return ready(run) ? run : null
  })

const stepIs = (stepId: string, status: WorkflowStepStatus) => (run: WorkflowRunDetail) => run.steps.find((s) => s.stepId === stepId)?.status === status
const runIs = (status: string) => (run: WorkflowRunDetail) => run.status === status
const statuses = (run: WorkflowRunDetail) => run.steps.map((s) => [s.stepId, s.status])

test('cancelling a live run aborts its in-flight steps and settles it cancelled', async () => {
  const { svc, worktree, log } = await bootWithWorktree()
  const id = write(worktree, 'slow', `${step('a', 'hang = true', 'after = []')}${step('b', 'hang = true', 'after = []')}${step('c', 'say = "never"', 'after = ["a", "b"]')}`)
  const runId = await start(svc, worktree, id)
  await until(svc, runId, (run) => stepIs('a', 'running')(run) && stepIs('b', 'running')(run))
  const events = await svc.events()

  expect(await svc.post(`/v1/workflow-runs/${runId}/cancel`)).toEqual({ status: 200, body: { ok: true } })

  const run = await until(svc, runId, runIs('cancelled'))
  expect(run.error).toBe('Run cancelled.')
  expect(statuses(run)).toEqual([['a', 'cancelled'], ['b', 'cancelled'], ['c', 'cancelled']])
  await waitFor(async () => log.includes('aborted a') && log.includes('aborted b'))
  expect(log).not.toContain('start c')
  expect(events.received.filter((m) => m.channel === 'workflows:run-changed').map((m) => (m.payload as { status: string }).status)).toEqual(['cancelling', 'cancelled'])
  events.close()

  // A settled run stays as it is.
  expect(await svc.post(`/v1/workflow-runs/${runId}/cancel`)).toEqual({ status: 200, body: { ok: true } })
  expect((await read(svc, runId)).status).toBe('cancelled')
  expect((await svc.post('/v1/workflow-runs/nope/cancel')).status).toBe(404)
})

test('killing a running step stops it alone, and the run settles cancelled with the reason', async () => {
  const { svc, worktree, log } = await bootWithWorktree()
  const id = write(worktree, 'stuck', `${step('a', 'say = "fine"')}${step('b', 'hang = true')}${step('c', 'say = "never"')}`)
  const runId = await start(svc, worktree, id)
  await until(svc, runId, stepIs('b', 'running'))

  expect((await svc.post(`/v1/workflow-runs/${runId}/kill`, {})).status).toBe(400)
  expect((await svc.post(`/v1/workflow-runs/${runId}/kill`, { stepId: 'nope' })).status).toBe(404)
  expect(await svc.post(`/v1/workflow-runs/${runId}/kill`, { stepId: 'b' })).toEqual({ status: 200, body: { ok: true } })

  const run = await until(svc, runId, runIs('cancelled'))
  expect(run.error).toBe("Step 'Step b' was killed.")
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([['a', 'done', null], ['b', 'cancelled', 'Step killed by user.'], ['c', 'pending', null]])
  await waitFor(async () => log.includes('aborted b'))
  expect(log).not.toContain('start c')
})

test('retrying a failed step runs it again and the run carries on from there', async () => {
  const { svc, worktree, log } = await bootWithWorktree()
  const id = write(worktree, 'flaky', `${step('a', 'say = "one"')}${step('b', 'failFirst = true\nsay = "two"')}${step('c', 'say = "three"')}`)
  const runId = await start(svc, worktree, id)
  const failed = await until(svc, runId, runIs('failed'))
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
  expect(statuses((await svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail)).toEqual([['a', 'done'], ['b', 'failed'], ['c', 'pending']])
  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b' })).toEqual({ status: 200, body: { ok: true } })

  const run = await until(svc, runId, runIs('done'))
  expect(run.error).toBeNull()
  expect(run.steps.map((s) => [s.stepId, s.status, s.result, s.error])).toEqual([['a', 'done', 'one', null], ['b', 'done', 'two', null], ['c', 'done', 'three', null]])
  expect(log).toEqual(['start a', 'start b', 'start b', 'start c'])

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b' })).toEqual({
    status: 409, body: { error: 'not_retryable', message: 'A done run cannot be retried.' },
  })
})

test('a retry brings back the work the failure interrupted', async () => {
  const { svc, worktree, log } = await bootWithWorktree()
  const id = write(worktree, 'pair', `${step('slow', 'hang = true', 'after = []')}${step('flaky', 'failFirst = true', 'after = []')}`)
  const runId = await start(svc, worktree, id)
  const failed = await until(svc, runId, runIs('failed'))
  expect(statuses(failed)).toEqual([['slow', 'cancelled'], ['flaky', 'failed']])

  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'flaky' })).status).toBe(200)
  const retried = await until(svc, runId, (run) => stepIs('flaky', 'done')(run) && stepIs('slow', 'running')(run))
  expect(retried.status).toBe('running')
  expect(log.filter((line) => line === 'start slow')).toHaveLength(2)
})

test('restarting the service re-queues the steps that were running and carries the run on', async () => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  const project = await addProject(first.svc, await initRepo())
  const worktree = ((await first.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const id = write(worktree, 'resume', `${step('a', 'say = "one"')}${step('b', 'hang = true')}${step('c', 'say = "three"')}`)
  const runId = await start(first.svc, worktree, id)
  await until(first.svc, runId, stepIs('b', 'running'))
  await first.svc.close()
  expect(first.log).toEqual(['start a', 'start b', 'aborted b'])

  // The step that hung last time answers this time.
  const second = await boot({ dataDir, home: first.home, hangs: false })
  const run = await until(second.svc, runId, runIs('done'))
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([['a', 'done', null], ['b', 'done', null], ['c', 'done', null]])
  expect(second.log).toEqual(['start b', 'start c'])
})

test('a run whose deadline passed while the service was stopped stops at its limit', async () => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  const project = await addProject(first.svc, await initRepo())
  const worktree = ((await first.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const id = write(worktree, 'late', `${step('a', 'hang = true')}${step('b', 'say = "never"')}`)
  const runId = await start(first.svc, worktree, id)
  await until(first.svc, runId, stepIs('a', 'running'))
  await first.svc.close()
  const db = new DatabaseSync(join(dataDir, 'workflows.sqlite'))
  db.prepare('UPDATE workflow_runs SET deadline_at = ? WHERE id = ?').run(Date.now() - 1_000, runId)
  db.close()

  const second = await boot({ dataDir, home: first.home })
  const run = await until(second.svc, runId, runIs('safety-rail'))
  expect(run.error).toBe('Safety rail: workflow deadline exhausted before restart recovery.')
  expect(statuses(run)).toEqual([['a', 'cancelled'], ['b', 'pending']])
  expect(second.log).toEqual([])
})

test('a run left cancelling finishes cancelling when the service starts', async () => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  const project = await addProject(first.svc, await initRepo())
  const worktree = ((await first.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const id = write(worktree, 'halfway', `${step('a', 'hang = true')}${step('b', 'say = "never"')}`)
  const runId = await start(first.svc, worktree, id)
  await until(first.svc, runId, stepIs('a', 'running'))
  await first.svc.close()
  const db = new DatabaseSync(join(dataDir, 'workflows.sqlite'))
  db.prepare("UPDATE workflow_runs SET status = 'cancelling', error = 'Run cancelled.' WHERE id = ?").run(runId)
  db.close()

  const second = await boot({ dataDir, home: first.home })
  const run = await until(second.svc, runId, runIs('cancelled'))
  expect(run.error).toBe('Run cancelled.')
  expect(statuses(run)).toEqual([['a', 'cancelled'], ['b', 'cancelled']])
  expect(second.log).toEqual([])
})

test('archiving a worktree cancels its live runs and keeps them; deleting it removes them', async () => {
  const { svc, project, worktree, log } = await bootWithWorktree()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const id = write(feature, 'long', `${step('a', 'hang = true')}`)
  const finished = write(feature, 'short', `${step('a', 'say = "ok"')}`)
  const done = await start(svc, feature, finished)
  await until(svc, done, runIs('done'))
  const live = await start(svc, feature, id)
  await until(svc, live, stepIs('a', 'running'))
  const elsewhere = await start(svc, worktree, write(worktree, 'long', `${step('a', 'hang = true')}`))
  await until(svc, elsewhere, stepIs('a', 'running'))

  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`, { force: true })).status).toBe(200)
  const cancelled = await read(svc, live)
  expect(cancelled).toMatchObject({ status: 'cancelled', error: 'The worktree was archived.' })
  expect(statuses(cancelled)).toEqual([['a', 'cancelled']])
  expect(log.filter((line) => line === 'aborted a')).toHaveLength(1)
  expect((await read(svc, done)).status).toBe('done')
  expect((await read(svc, elsewhere)).status).toBe('running')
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
  const project = await addProject(first.svc, await initRepo())
  const worktree = ((await first.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const id = write(worktree, 'gated', `[[steps]]\nid = "ok"\nname = "Check"\nkind = "gate-human"\n${step('a', 'say = "after"')}`)
  const runId = await start(first.svc, worktree, id)
  await until(first.svc, runId, runIs('gated'))
  await first.svc.close()

  const second = await boot({ dataDir, home: first.home })
  expect(statuses(await read(second.svc, runId))).toEqual([['ok', 'waiting-gate'], ['a', 'pending']])
  expect((await second.svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId: 'ok', approved: true })).status).toBe(200)
  const run = await until(second.svc, runId, runIs('done'))
  expect(statuses(run)).toEqual([['ok', 'done'], ['a', 'done']])
})
