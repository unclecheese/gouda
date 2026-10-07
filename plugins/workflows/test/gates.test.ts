import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { StepKindContribution, WorkflowNotice, WorkflowRunDetail, WorkflowStepStatus } from '../src/contract.ts'
import { workflowsPlugin } from '../src/server/plugin.ts'

const running: TestService[] = []
const homes: string[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((svc) => svc.close()))
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** A kind that answers what its `with` says, fails, or stops at a limit, and logs that it started. */
function scriptedKind(log: string[]): StepKindContribution {
  return {
    describe: {
      label: 'Scripted',
      description: 'Does what its with table says.',
      icon: 'check',
      fields: [{ id: 'say', label: 'Say', type: 'text' }, { id: 'fail', label: 'Fail', type: 'text' }, { id: 'rail', label: 'Rail', type: 'text' }],
      output: { description: 'What it said.' },
    },
    handler: async (ctx) => {
      const config = ctx.def.with as { say?: string; fail?: string; rail?: string }
      log.push(ctx.step.stepId)
      if (config.fail) return { status: 'failed', error: config.fail }
      if (config.rail) return { status: 'safety-rail', error: config.rail }
      return { status: 'done', result: config.say ?? '' }
    },
  }
}

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  const log: string[] = []
  const workflows = workflowsPlugin({ home })
  workflows.register('test:scripted', scriptedKind(log))
  const svc = await bootService({ plugins: [workflows] })
  running.push(svc)
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { svc, worktree, log }
}

const write = (worktree: Worktree, file: string, text: string) => {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), text)
}

const scripted = (id: string, settings: string, after?: string[]) => `
[[steps]]
id = "${id}"
name = "Step ${id}"
kind = "test:scripted"
${after ? `after = ${JSON.stringify(after)}\n` : ''}[steps.with]
${settings}
`

const gate = (id: string, name: string, after?: string[]) => `
[[steps]]
id = "${id}"
name = "${name}"
kind = "gate-human"
${after ? `after = ${JSON.stringify(after)}\n` : ''}`

const start = async (svc: TestService, worktree: Worktree, workflowId: string) => {
  const res = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
  expect(res.status).toBe(201)
  return (res.body as WorkflowRunDetail).id
}

const detail = async (svc: TestService, runId: string) => (await svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail

const reaches = (svc: TestService, runId: string, status: string) =>
  waitFor(async () => {
    const run = await detail(svc, runId)
    return run.status === status ? run : null
  })

const stepStatuses = (run: WorkflowRunDetail): [string, WorkflowStepStatus][] => run.steps.map((s) => [s.stepId, s.status])

const notices = (events: { received: { channel: string; payload: unknown }[] }) =>
  events.received.filter((m) => m.channel === 'workflows:notice').map((m) => m.payload as WorkflowNotice)

const answer = (svc: TestService, runId: string, stepId: string, approved: boolean) => svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId, approved })

const SHIP = `format_version = 1\nname = "Ship"\n${scripted('build', 'say = "built"')}${gate('ok', 'Approve the release')}${scripted('deploy', 'say = "deployed"')}`

test('a gate parks the run as needing you, and approving it carries the run on', async () => {
  const { svc, worktree, log } = await boot()
  write(worktree, 'ship', SHIP)
  const events = await svc.events()

  const runId = await start(svc, worktree, 'repo:ship')
  const gated = await reaches(svc, runId, 'gated')
  expect(stepStatuses(gated)).toEqual([['build', 'done'], ['ok', 'waiting-gate'], ['deploy', 'pending']])
  expect(log).toEqual(['build'])

  const approved = await answer(svc, runId, 'ok', true)
  expect(approved.status).toBe(200)
  const run = await reaches(svc, runId, 'done')
  expect(stepStatuses(run)).toEqual([['build', 'done'], ['ok', 'done'], ['deploy', 'done']])
  expect(run.steps[1]!.result).toEqual({ approved: true })
  expect(log).toEqual(['build', 'deploy'])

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
  const { svc, worktree, log } = await boot()
  write(worktree, 'ship', SHIP)
  const events = await svc.events()

  const runId = await start(svc, worktree, 'repo:ship')
  await reaches(svc, runId, 'gated')
  expect((await answer(svc, runId, 'ok', false)).status).toBe(200)

  const run = await reaches(svc, runId, 'failed')
  expect(run.error).toBe("Gate 'Approve the release' rejected.")
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([
    ['build', 'done', null],
    ['ok', 'failed', 'Rejected at the human gate.'],
    ['deploy', 'pending', null],
  ])
  expect(log).toEqual(['build'])
  const failed = await events.next((m) => m.channel === 'workflows:notice' && (m.payload as WorkflowNotice).kind === 'run-failed')
  expect(failed.payload).toEqual({ worktreeId: worktree.id, runId, kind: 'run-failed', message: 'Ship failed' })
  events.close()
})

test('a gate answered twice is refused, and so is an answer for no gate', async () => {
  const { svc, worktree } = await boot()
  write(worktree, 'ship', SHIP)

  const runId = await start(svc, worktree, 'repo:ship')
  await reaches(svc, runId, 'gated')
  expect((await answer(svc, runId, 'ok', true)).status).toBe(200)
  expect(await answer(svc, runId, 'ok', true)).toEqual({ status: 409, body: { error: 'gate-resolved', message: 'This gate was already answered.' } })
  expect((await answer(svc, runId, 'ok', false)).status).toBe(409)
  expect((await answer(svc, runId, 'build', true)).status).toBe(409)
  await reaches(svc, runId, 'done')

  expect((await answer(svc, runId, 'nope', true)).status).toBe(404)
  expect((await answer(svc, 'nope', 'ok', true)).status).toBe(404)
  expect((await svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId: 'ok' })).body).toMatchObject({ error: 'invalid_body' })
})

test('two gates side by side keep the run needing you until both are answered', async () => {
  const { svc, worktree } = await boot()
  write(worktree, 'pair', `format_version = 1\nname = "Pair"\n${gate('left', 'Left', [])}${gate('right', 'Right', [])}${scripted('join', 'say = "joined"', ['left', 'right'])}`)

  const runId = await start(svc, worktree, 'repo:pair')
  await waitFor(async () => stepStatuses(await detail(svc, runId)).filter(([, status]) => status === 'waiting-gate').length === 2)
  await answer(svc, runId, 'left', true)
  const half = await detail(svc, runId)
  expect(half.status).toBe('gated')
  expect(stepStatuses(half)).toEqual([['left', 'done'], ['right', 'waiting-gate'], ['join', 'pending']])

  await answer(svc, runId, 'right', true)
  expect(stepStatuses(await reaches(svc, runId, 'done'))).toEqual([['left', 'done'], ['right', 'done'], ['join', 'done']])
})

test('an autonomous workflow passes its gates through without asking', async () => {
  const { svc, worktree, log } = await boot()
  write(worktree, 'auto', SHIP.replace('name = "Ship"', 'name = "Ship"\nposture = "autonomous"'))
  const events = await svc.events()

  const runId = await start(svc, worktree, 'repo:auto')
  const run = await reaches(svc, runId, 'done')
  expect(run.posture).toBe('autonomous')
  expect(stepStatuses(run)).toEqual([['build', 'done'], ['ok', 'done'], ['deploy', 'done']])
  expect(run.steps[1]!.result).toEqual({ approved: 'autonomous' })
  expect(log).toEqual(['build', 'deploy'])

  await waitFor(async () => notices(events).length > 0)
  events.close()
  const statuses = events.received.filter((m) => m.channel === 'workflows:run-changed').map((m) => (m.payload as { status: string }).status)
  expect(statuses).not.toContain('gated')
  expect(notices(events).map((notice) => notice.kind)).toEqual(['run-done'])
})

test('a run that fails or stops at a limit says so', async () => {
  const { svc, worktree } = await boot()
  write(worktree, 'broken', `format_version = 1\nname = "Broken"\n${scripted('a', 'fail = "no"')}`)
  write(worktree, 'railed', `format_version = 1\nname = "Railed"\n${scripted('a', 'rail = "too long"')}`)
  const events = await svc.events()

  await reaches(svc, await start(svc, worktree, 'repo:broken'), 'failed')
  await reaches(svc, await start(svc, worktree, 'repo:railed'), 'safety-rail')
  await waitFor(async () => notices(events).length === 2)
  events.close()
  expect(notices(events).map((notice) => [notice.kind, notice.message])).toEqual([
    ['run-failed', 'Broken failed'],
    ['run-failed', 'Railed stopped at a limit'],
  ])
})
