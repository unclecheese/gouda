import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { StepKindContribution, WorkflowCatalog, WorkflowListing, WorkflowRun, WorkflowRunDetail } from '../src/contract.ts'
import { workflowsPlugin } from '../src/server/plugin.ts'

const running: TestService[] = []
const homes: string[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((svc) => svc.close()))
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** A kind that does what its `with` says: answer, fail, or wait a little first, and logs what it saw. */
function scriptedKind(log: string[]): StepKindContribution {
  return {
    describe: {
      label: 'Scripted',
      description: 'Does what its with table says.',
      icon: 'check',
      fields: [
        { id: 'say', label: 'Say', type: 'text' },
        { id: 'fail', label: 'Fail', type: 'text' },
        { id: 'delayMs', label: 'Delay', type: 'number', min: 0, max: 1000 },
      ],
      output: { description: 'What it said.' },
    },
    handler: async (ctx) => {
      const config = ctx.def.with as { say?: string; fail?: string; delayMs?: number }
      log.push(`start ${ctx.step.stepId}${ctx.upstream.length ? ` after ${ctx.upstream.map((u) => `${u.id}=${u.output}`).join(',')}` : ''}`)
      ctx.emit({ at: Date.now(), event: { type: 'progress', text: `working on ${ctx.step.stepId}` } })
      await new Promise((resolve) => setTimeout(resolve, config.delayMs ?? 0))
      log.push(`end ${ctx.step.stepId}`)
      if (config.fail) return { status: 'failed', error: config.fail }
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
  return { svc, home, worktree, log, project }
}

const write = (base: string, file: string, text: string) => {
  mkdirSync(join(base, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(base, '.gouda', 'workflows', `${file}.toml`), text)
}

const step = (id: string, settings: string) => `
[[steps]]
id = "${id}"
name = "Step ${id}"
kind = "test:scripted"
[steps.with]
${settings}
`

const start = async (svc: TestService, worktree: Worktree, workflowId: string) => {
  const res = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
  expect(res.status).toBe(201)
  return res.body as WorkflowRunDetail
}

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'safety-rail', 'completed-with-failures'])
const settled = (svc: TestService, runId: string) =>
  waitFor(async () => {
    const run = (await svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
    return TERMINAL.has(run.status) ? run : null
  })

test('a run executes its steps one after another, each seeing the one before', async () => {
  const { svc, worktree, log } = await boot()
  write(worktree.path, 'chain', `format_version = 1\nname = "Chain"\n${step('a', 'say = "one"\ndelayMs = 30')}${step('b', 'say = "two"')}${step('c', 'say = "three"')}`)

  const started = await start(svc, worktree, 'repo:chain')
  expect(started).toMatchObject({ worktreeId: worktree.id, workflowId: 'repo:chain', name: 'Chain', posture: 'gated', inputs: {} })
  expect(started.steps.map((s) => [s.idx, s.stepId, s.name, s.kind])).toEqual([
    [0, 'a', 'Step a', 'test:scripted'],
    [1, 'b', 'Step b', 'test:scripted'],
    [2, 'c', 'Step c', 'test:scripted'],
  ])

  const run = await settled(svc, started.id)
  expect(run.status).toBe('done')
  expect(run.error).toBeNull()
  expect(run.steps.map((s) => [s.stepId, s.status, s.result])).toEqual([['a', 'done', 'one'], ['b', 'done', 'two'], ['c', 'done', 'three']])
  expect(log).toEqual(['start a', 'end a', 'start b after a=one', 'end b', 'start c after b=two', 'end c'])
})

test('a failed step halts the run, and the steps after it never start', async () => {
  const { svc, worktree, log } = await boot()
  write(worktree.path, 'halt', `format_version = 1\nname = "Halt"\n${step('a', 'say = "fine"')}${step('b', 'fail = "it broke"')}${step('c', 'say = "never"')}`)

  const run = await settled(svc, (await start(svc, worktree, 'repo:halt')).id)
  expect(run.status).toBe('failed')
  expect(run.error).toBe("Step 'Step b': it broke")
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([['a', 'done', null], ['b', 'failed', 'it broke'], ['c', 'pending', null]])
  expect(log).not.toContain('start c')
})

test('status edges and step events are published as the run goes', async () => {
  const { svc, worktree } = await boot()
  write(worktree.path, 'pair', `format_version = 1\nname = "Pair"\n${step('a', 'say = "one"')}${step('b', 'say = "two"')}`)
  const events = await svc.events()

  const runId = (await start(svc, worktree, 'repo:pair')).id
  await events.next((m) => m.channel === 'workflows:run-changed' && (m.payload as { status: string }).status === 'done')
  events.close()

  const mine = events.received.filter((m) => m.channel.startsWith('workflows:'))
  expect(mine.filter((m) => m.channel === 'workflows:run-changed').map((m) => m.payload)).toEqual([
    { worktreeId: worktree.id, runId, status: 'running' },
  ])
  expect(mine.filter((m) => m.channel === 'workflows:step-changed').map((m) => m.payload)).toEqual([
    { runId, stepId: 'a', status: 'running' },
    { runId, stepId: 'a', status: 'done' },
    { runId, stepId: 'b', status: 'running' },
    { runId, stepId: 'b', status: 'done' },
  ])
  expect(mine.filter((m) => m.channel === 'workflows:step-event').map((m) => m.payload)).toEqual([
    { runId, stepId: 'a', event: { type: 'progress', text: 'working on a' } },
    { runId, stepId: 'b', event: { type: 'progress', text: 'working on b' } },
  ])
})

test('runs list per worktree and across worktrees, newest first, and one reads back with its steps', async () => {
  const { svc, worktree, home } = await boot()
  write(home, 'one', `format_version = 1\nname = "One"\n${step('a', 'say = "x"')}`)
  write(home, 'two', `format_version = 1\nname = "Two"\n${step('a', 'say = "y"')}`)
  const other = await addProject(svc, await initRepo({ name: 'other' }))
  const elsewhere = ((await svc.get(`/v1/worktrees?projectId=${other.id}`)).body as Worktree[])[0]!

  const first = await settled(svc, (await start(svc, worktree, 'user:one')).id)
  const second = await settled(svc, (await start(svc, worktree, 'user:two')).id)
  const third = await settled(svc, (await start(svc, elsewhere, 'user:one')).id)

  const names = (runs: WorkflowRun[]) => runs.map((run) => [run.id, run.name])
  expect(names((await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body)).toEqual([[second.id, 'Two'], [first.id, 'One']])
  expect(names((await svc.get(`/v1/worktrees/${elsewhere.id}/workflow-runs`)).body)).toEqual([[third.id, 'One']])
  expect(names((await svc.get('/v1/workflow-runs')).body)).toEqual([[third.id, 'One'], [second.id, 'Two'], [first.id, 'One']])
  expect(names((await svc.get('/v1/workflow-runs?limit=2')).body)).toEqual([[third.id, 'One'], [second.id, 'Two']])
  expect(((await svc.get('/v1/workflow-runs/worktrees')).body as string[]).sort()).toEqual([worktree.id, elsewhere.id].sort())

  const detail = (await svc.get(`/v1/workflow-runs/${first.id}`)).body as WorkflowRunDetail
  expect(detail).toMatchObject({ id: first.id, worktreeId: worktree.id, status: 'done', def: { name: 'One', formatVersion: 1 } })
  expect(detail.steps.map((s) => [s.stepId, s.status])).toEqual([['a', 'done']])
  expect((await svc.get('/v1/workflow-runs/nope')).status).toBe(404)
  expect((await svc.get('/v1/worktrees/nope/workflow-runs')).status).toBe(404)
})

test('starting refuses an unknown workflow, an unreadable one and an archived worktree', async () => {
  const { svc, worktree, project } = await boot()
  write(worktree.path, 'broken', 'format_version = 1\nname = "Broken"\n[[steps]]\nid = "a"\nafter = ["a"]\n')

  expect((await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, {})).status).toBe(400)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:missing' })).status).toBe(404)
  const unreadable = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:broken' })
  expect(unreadable).toEqual({ status: 400, body: { error: 'workflow_unreadable', message: "step 'a' waits on itself" } })

  const feature = await createWorktree(svc, project, { name: 'feature' })
  write(feature.path, 'ok', `format_version = 1\nname = "Ok"\n${step('a', 'say = "x"')}`)
  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`, { force: true })).status).toBe(200)
  const archived = await svc.post(`/v1/worktrees/${feature.id}/workflow-runs`, { workflowId: 'repo:ok' })
  expect(archived.body).toMatchObject({ error: 'worktree_unavailable' })
  expect(archived.status).toBe(409)
})

const INPUTS = `
[[inputs]]
name = "issue"
label = "Issue"
required = true

[[inputs]]
name = "focus"
default = "anything"

[[inputs]]
name = "tries"
schema_json = '{"type":"number"}'
default_json = "2"

[[inputs]]
name = "env"
schema_json = '{"type":"string","enum":["staging","production"]}'

[[inputs]]
name = "dry"
schema_json = '{"type":"boolean"}'
`

test('starting fills defaults, freezes the inputs into the run and renders them into each step', async () => {
  const { svc, worktree, log } = await boot()
  write(worktree.path, 'fix', `format_version = 1\nname = "Fix"\n${INPUTS}
${step('plan', 'say = "Plan for ${inputs.issue} (${inputs.focus}, ${inputs.tries} tries, ${inputs.env})"')}
${step('apply', 'say = "Apply: ${steps.plan.output}; dry ${inputs.dry}"\ndelayMs = 5')}`)

  const res = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:fix', inputs: { issue: 'It crashes', dry: true } })
  expect(res.status).toBe(201)
  const started = res.body as WorkflowRunDetail
  expect(started.inputs).toEqual({ issue: 'It crashes', focus: 'anything', tries: 2, dry: true })

  write(worktree.path, 'fix', `format_version = 1\nname = "Fix"\n${step('plan', 'say = "edited"')}`)
  const run = await settled(svc, started.id)
  expect(run.status).toBe('done')
  expect(run.inputs).toEqual(started.inputs)
  expect(run.steps.map((s) => [s.stepId, s.result])).toEqual([
    ['plan', 'Plan for It crashes (anything, 2 tries, )'],
    ['apply', 'Apply: Plan for It crashes (anything, 2 tries, ); dry true'],
  ])
  expect(run.steps[1]!.inputs).toEqual({ with: { say: 'Apply: Plan for It crashes (anything, 2 tries, ); dry true', delayMs: 5 } })
  expect(log).toContain('start apply after plan=Plan for It crashes (anything, 2 tries, )')
})

test('starting refuses a missing required input, an undeclared one and a value of the wrong type, before any run exists', async () => {
  const { svc, worktree, log } = await boot()
  write(worktree.path, 'fix', `format_version = 1\nname = "Fix"\n${INPUTS}\n${step('plan', 'say = "${inputs.issue}"')}`)
  const refuse = (inputs: unknown) => svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:fix', inputs })

  expect(await refuse({})).toEqual({ status: 400, body: { error: 'invalid_inputs', message: "workflow 'Fix' needs a value for input 'issue'" } })
  expect(await refuse({ issue: 'x', branch: 'main' })).toEqual({ status: 400, body: { error: 'invalid_inputs', message: "workflow 'Fix' has no input 'branch'" } })
  expect(await refuse({ issue: 'x', tries: 'three', env: 'dev' })).toEqual({
    status: 400,
    body: { error: 'invalid_inputs', message: "input 'tries' must be a number\ninput 'env' must be one of staging, production" },
  })
  expect((await refuse(['x'])).body).toEqual({ error: 'invalid_body', message: 'Inputs must be an object.' })

  expect((await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body).toEqual([])
  expect(log).toEqual([])
})

test('a step whose kind isn’t available lists normally, but starting it is refused, naming the kind', async () => {
  const { svc, worktree } = await boot()
  write(worktree.path, 'ask', 'format_version = 1\nname = "Ask"\n[[steps]]\nid = "plan"\nname = "Plan"\nprompt = "Plan it"\n')
  write(worktree.path, 'fetch', `format_version = 1\nname = "Fetch"\n${step('a', 'say = "x"')}[[steps]]\nid = "get"\nname = "Get"\nkind = "http:request"\n`)
  write(worktree.path, 'spread', 'format_version = 1\nname = "Spread"\n[[steps]]\nid = "a"\nname = "Spread"\nkind = "fan-out"\n')
  write(worktree.path, 'ship', 'format_version = 1\nname = "Ship"\n[[steps]]\nid = "ci"\nname = "CI"\nkind = "gate-policy"\npolicy = "checks-green"\n')

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(workflows.map((w) => w.id)).toEqual(['repo:ask', 'repo:fetch', 'repo:ship', 'repo:spread'])
  expect(errors).toEqual([])

  const refused = async (workflowId: string) => {
    const res = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: 'step_kind_unavailable' })
    return (res.body as { message: string }).message
  }
  expect(await refused('repo:ask')).toBe("Step 'Plan' cannot run. Workflow step 'agent' is not available.")
  expect(await refused('repo:fetch')).toBe("Step 'Get' cannot run. Plugin 'http' does not provide workflow step 'http:request'.")
  expect(await refused('repo:spread')).toBe("Step 'Spread' has unknown kind 'fan-out'.")
  expect(await refused('repo:ship')).toBe("Step 'CI' cannot run. Workflow step 'gate-policy' is not available.")
  expect((await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body).toEqual([])
})

test('the catalog lists every kind with its description, and the host checks a contributed kind’s fields', async () => {
  const { svc, worktree } = await boot()
  const catalog = (await svc.get('/v1/workflows/catalog')).body as WorkflowCatalog
  expect(catalog.kinds.map((kind) => [kind.id, kind.pluginId, kind.describe.label])).toEqual([
    ['agent', null, 'Ask an agent'],
    ['decide', null, 'Ask AI to decide'],
    ['gate-human', null, 'Wait for a person'],
    ['gate-policy', null, 'Check a policy'],
    ['ci-loop', null, 'Fix the checks'],
    ['test:scripted', 'test', 'Scripted'],
  ])

  write(worktree.path, 'checked', `format_version = 1\nname = "Checked"\n${step('a', 'delayMs = 5000')}`)
  const { errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(errors.map((e) => [e.id, e.message])).toEqual([['repo:checked', "step 'Step a' delay must be between 0 and 1000"]])
})

test('a contribution is refused without a plugin prefix, twice, or with an incomplete description', () => {
  const workflows = workflowsPlugin()
  const kind = scriptedKind([])
  expect(() => workflows.register('scripted', kind)).toThrow("Step kind 'scripted' needs a plugin prefix, as in 'terminal:command'.")
  workflows.register('test:scripted', kind)
  expect(() => workflows.register('test:scripted', kind)).toThrow("Step kind 'test:scripted' is already registered.")
  expect(() => workflows.register('test:bare', { ...kind, describe: { ...kind.describe, label: '' } })).toThrow('describe.label is required')
})
