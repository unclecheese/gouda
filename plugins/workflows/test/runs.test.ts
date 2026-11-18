import { expect, test } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import { changesPlugin } from '@gouda/plugin-changes/server/plugin.ts'
import { addProject, createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { WorkflowCatalog, WorkflowListing, WorkflowRun, WorkflowRunDetail } from '../src/contract.ts'
import { workflowsPlugin, type WorkflowsPlugin } from '../src/server/plugin.ts'
import { boot, flow, scripted, scriptedKind, stepIs, TERMINAL } from './support.ts'

test('a run executes its steps one after another, each seeing the one before', async () => {
  const { worktree, log, write, start, read, settled } = await boot()
  write('chain', flow('Chain', `${scripted('a', 'say = "one"\ndelayMs = 30')}${scripted('b', 'say = "two"')}${scripted('c', 'say = "three"')}`))

  const started = await read(await start('repo:chain'))
  expect(started).toMatchObject({ worktreeId: worktree.id, workflowId: 'repo:chain', name: 'Chain', posture: 'gated', inputs: {} })
  expect(started.steps.map((s) => [s.idx, s.stepId, s.name, s.kind])).toEqual([
    [0, 'a', 'Step a', 'test:scripted'],
    [1, 'b', 'Step b', 'test:scripted'],
    [2, 'c', 'Step c', 'test:scripted'],
  ])

  const run = await settled(started.id)
  expect(run.status).toBe('done')
  expect(run.error).toBeNull()
  expect(run.steps.map((s) => [s.stepId, s.status, s.result])).toEqual([['a', 'done', 'one'], ['b', 'done', 'two'], ['c', 'done', 'three']])
  expect(log).toEqual(['start a', 'start b after a=one', 'start c after b=two'])
})

test('a failed step halts the run, and the steps after it never start', async () => {
  const { log, write, start, settled } = await boot()
  write('halt', flow('Halt', `${scripted('a', 'say = "fine"')}${scripted('b', 'fail = "it broke"')}${scripted('c', 'say = "never"')}`))

  const run = await settled(await start('repo:halt'))
  expect(run.status).toBe('failed')
  expect(run.error).toBe("Step 'Step b': it broke")
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([['a', 'done', null], ['b', 'failed', 'it broke'], ['c', 'pending', null]])
  expect(log).not.toContain('start c')
})

test('status edges and step events are published as the run goes', async () => {
  const { svc, worktree, write, start } = await boot()
  write('pair', flow('Pair', `${scripted('a', 'say = "one"')}${scripted('b', 'say = "two"')}`))
  const events = await svc.events()

  const runId = await start('repo:pair')
  await events.next((m) => m.channel === 'workflows:run-changed' && (m.payload as { status: string }).status === 'done')
  events.close()

  const mine = events.received.filter((m) => m.channel.startsWith('workflows:'))
  expect(mine.filter((m) => m.channel === 'workflows:run-changed').map((m) => m.payload)).toEqual([
    { worktreeId: worktree.id, runId, rootRunId: runId, status: 'running' },
  ])
  expect(mine.filter((m) => m.channel === 'workflows:step-changed').map((m) => m.payload)).toEqual([
    { runId, rootRunId: runId, stepId: 'a', status: 'running' },
    { runId, rootRunId: runId, stepId: 'a', status: 'done' },
    { runId, rootRunId: runId, stepId: 'b', status: 'running' },
    { runId, rootRunId: runId, stepId: 'b', status: 'done' },
  ])
  expect(mine.filter((m) => m.channel === 'workflows:step-event').map((m) => m.payload)).toEqual([
    { runId, stepId: 'a', event: { type: 'progress', text: 'working on a' } },
    { runId, stepId: 'b', event: { type: 'progress', text: 'working on b' } },
  ])
})

test('a running step’s output so far reads back with its run, and goes once the step moves on', async () => {
  const { svc, write, start, until } = await boot({
    plugins: (workflows) => {
      workflows.register('test:chatty', {
        describe: { label: 'Chatty', description: 'Says two things, then waits.', icon: 'terminal', fields: [], output: { description: 'Nothing.' } },
        handler: async (ctx) => {
          ctx.emit({ at: Date.now(), event: { type: 'stdout', text: 'one\n' } })
          ctx.emit({ at: Date.now(), event: { type: 'progress', text: 'not output' } })
          ctx.emit({ at: Date.now(), event: { type: 'stderr', text: 'two\n' } })
          await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }))
          return { status: 'cancelled', error: 'Step cancelled.' }
        },
      })
      return []
    },
  })
  const runId = await start(write('chatty', flow('Chatty', '\n[[steps]]\nid = "a"\nname = "Step a"\nkind = "test:chatty"\n')))

  const running = await until(runId, (run) => run.steps[0]?.liveOutput != null)
  expect(running.steps.map((s) => [s.status, s.liveOutput])).toEqual([['running', 'one\ntwo\n']])
  await svc.post(`/v1/workflow-runs/${runId}/cancel`, {})
  const stopped = await until(runId, (run) => TERMINAL.has(run.status))
  expect(stopped.steps[0]!.liveOutput).toBeUndefined()
})

test('runs list per worktree and across worktrees, newest first, and one reads back with its steps', async () => {
  const { svc, worktree, home, write, start, settled } = await boot()
  write('one', flow('One', scripted('a', 'say = "x"')), home)
  write('two', flow('Two', scripted('a', 'say = "y"')), home)
  const other = await addProject(svc, await initRepo({ name: 'other' }))
  const elsewhere = ((await svc.get(`/v1/worktrees?projectId=${other.id}`)).body as Worktree[])[0]!

  const first = await settled(await start('user:one'))
  const second = await settled(await start('user:two'))
  const third = await settled(await start('user:one', undefined, elsewhere))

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
  const { svc, worktree, write } = await boot()
  const project = ((await svc.get('/v1/projects')).body as Project[])[0]!
  write('broken', 'format_version = 1\nname = "Broken"\n[[steps]]\nid = "a"\nafter = ["a"]\n')

  expect((await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, {})).status).toBe(400)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:missing' })).status).toBe(404)
  const unreadable = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:broken' })
  expect(unreadable).toEqual({ status: 400, body: { error: 'workflow_unreadable', message: "step 'a' waits on itself" } })

  const feature = await createWorktree(svc, project, { name: 'feature' })
  write('ok', flow('Ok', scripted('a', 'say = "x"')), feature.path)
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
  const { log, write, start, read, settled } = await boot()
  write('fix', flow('Fix', `${INPUTS}
${scripted('plan', 'say = "Plan for ${inputs.issue} (${inputs.focus}, ${inputs.tries} tries, ${inputs.env})"')}
${scripted('apply', 'say = "Apply: ${steps.plan.output}; dry ${inputs.dry}"\ndelayMs = 5')}`))

  const started = await read(await start('repo:fix', { issue: 'It crashes', dry: true }))
  expect(started.inputs).toEqual({ issue: 'It crashes', focus: 'anything', tries: 2, dry: true })

  write('fix', flow('Fix', scripted('plan', 'say = "edited"')))
  const run = await settled(started.id)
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
  const { svc, worktree, log, write } = await boot()
  write('fix', flow('Fix', `${INPUTS}\n${scripted('plan', 'say = "${inputs.issue}"')}`))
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

test('a kind nobody provides is flagged in the list, naming it; a built-in without its plugin lists, and starting it is refused', async () => {
  const { svc, worktree, write } = await boot()
  write('ask', 'format_version = 1\nname = "Ask"\n[[steps]]\nid = "plan"\nname = "Plan"\nprompt = "Plan it"\n')
  write('fetch', `${flow('Fetch', scripted('a', 'say = "x"'))}[[steps]]\nid = "get"\nname = "Get"\nkind = "http:request"\n`)
  write('spread', 'format_version = 1\nname = "Spread"\n[[steps]]\nid = "a"\nname = "Spread"\nkind = "fan-out"\n')
  write('ship', 'format_version = 1\nname = "Ship"\n[[steps]]\nid = "ci"\nname = "CI"\nkind = "gate-policy"\npolicy = "checks-green"\n')

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(workflows.map((w) => w.id)).toEqual(['repo:ask', 'repo:ship'])
  expect(errors.map((e) => [e.id, e.message])).toEqual([
    ['repo:fetch', "Step 'Get' cannot run. Plugin 'http' does not provide workflow step 'http:request'."],
    ['repo:spread', "Step 'Spread' has unknown kind 'fan-out'."],
  ])

  const refused = async (workflowId: string) => {
    const res = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: 'step_kind_unavailable' })
    return (res.body as { message: string }).message
  }
  expect(await refused('repo:ask')).toBe("Step 'Plan' cannot run. Workflow step 'agent' is not available.")
  expect(await refused('repo:ship')).toBe("Step 'CI' cannot run. Workflow step 'gate-policy' is not available.")
  expect(await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:fetch' })).toEqual({
    status: 400, body: { error: 'workflow_unreadable', message: "Step 'Get' cannot run. Plugin 'http' does not provide workflow step 'http:request'." },
  })
  expect((await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body).toEqual([])
})

test('the catalog lists every kind with its description, and the host checks a contributed kind’s fields', async () => {
  const { svc, worktree, write } = await boot()
  const catalog = (await svc.get('/v1/workflows/catalog')).body as WorkflowCatalog
  expect(catalog.kinds.map((kind) => [kind.id, kind.pluginId, kind.describe.label])).toEqual([
    ['agent', null, 'Ask an agent'],
    ['decide', null, 'Ask AI to decide'],
    ['if', null, 'If / otherwise'],
    ['gate-human', null, 'Wait for a person'],
    ['gate-policy', null, 'Check a policy'],
    ['ci-loop', null, 'Fix the checks'],
    ['workflow', null, 'Run a workflow'],
    ['for-each', null, 'For each'],
    ['gouda:notify', 'gouda', 'Notify'],
    ['gouda:archive-worktree', 'gouda', 'Archive worktree'],
    ['gouda:checkout-pr', 'gouda', 'Check out pull request'],
    ['test:scripted', 'test', 'Scripted'],
  ])

  write('checked', flow('Checked', scripted('a', 'delayMs = 5000')))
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

test('a live run makes its worktree busy, so a pull there asks first', async () => {
  const { svc, worktree, write, start, until, settled } = await boot({ plugins: (workflows) => [changesPlugin({ busy: [workflows.busy] })] })
  write('wait', flow('Wait', scripted('wait', 'hang = true')))
  const runId = await start('repo:wait')
  await until(runId, stepIs('wait', 'running'))

  const busy = await svc.post(`/v1/worktrees/${worktree.id}/changes/pull`)
  expect(busy.status).toBe(409)
  expect(busy.body).toEqual({ error: 'worktree_busy', message: 'A workflow run is working in this worktree.' })

  await svc.post(`/v1/workflow-runs/${runId}/cancel`)
  await settled(runId)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/changes/pull`)).body).toMatchObject({ error: 'no_remote' })
})

test('a step working in a worktree of its own makes that worktree busy, both for the run and for its Claude turn', async () => {
  let probes: Array<(worktreeId: string) => string | null> = []
  const { svc, write, start, until, settled } = await boot({
    agents: true,
    plugins: (workflows, agents) => {
      probes = [workflows.busy, agents!.busy]
      return [changesPlugin({ busy: [workflows.busy] })]
    },
  })
  write('try', flow('Try', '[[steps]]\nid = "spike"\nname = "Spike"\nprompt = "wait"\nisolation = "worktree"\n'))
  const runId = await start('repo:try')
  const run = await until(runId, (r) => r.steps[0]!.worktreeId != null)
  const isolated = run.steps[0]!.worktreeId!
  await waitFor(async () => ((await svc.get('/v1/sessions')).body as Session[]).find((s) => s.worktreeId === isolated && s.state === 'running') ?? null)

  expect(probes[0]!(isolated)).toBe('A workflow run is working in this worktree.')
  expect(probes[1]!(isolated)).toBe('A workflow step’s Claude is working in this worktree.')
  const busy = await svc.post(`/v1/worktrees/${isolated}/changes/pull`)
  expect(busy.body).toEqual({ error: 'worktree_busy', message: 'A workflow run is working in this worktree.' })

  await svc.post(`/v1/workflow-runs/${runId}/cancel`)
  await settled(runId)
  expect(probes[0]!(isolated)).toBeNull()
})

test('another plugin starts a workflow by its file name, and its pull request input takes the pull request it’s given', async () => {
  let workflows!: WorkflowsPlugin
  const { worktree, write, read, settled } = await boot({ plugins: (plugin) => ((workflows = plugin), []) })
  const inputs = `
[[inputs]]
name = "pr"
for = "pr"
required = true
schema_json = '{"type":"number"}'

[[inputs]]
name = "size"
required = true
`
  write('seed', `${flow('Seed', scripted('a', 'say = "seeded"'))}${inputs}`)

  const runId = await workflows.start(worktree.id, 'seed', { size: 'small' }, 7)
  expect(await read(runId)).toMatchObject({ workflowId: 'repo:seed', inputs: { pr: 7, size: 'small' } })
  expect((await settled(runId)).status).toBe('done')
  expect(await read(await workflows.start(worktree.id, 'repo:seed', { size: 'big', pr: 9 }, 7))).toMatchObject({ inputs: { pr: 9, size: 'big' } })

  await expect(workflows.start(worktree.id, 'seed', { size: 'small' }, null)).rejects.toThrow(/pr/)
  await expect(workflows.start(worktree.id, 'nope', {}, 7)).rejects.toThrow(/Workflow/)
})
