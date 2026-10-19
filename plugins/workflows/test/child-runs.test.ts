import { expect, test } from 'vitest'
import type { Project } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import type { StepKindContribution, WorkflowListing, WorkflowRun, WorkflowRunDetail } from '../src/contract.ts'
import { boot as bootService, flow, runIs, scripted, stepIs, tempFolder, type BootOptions } from './support.ts'

/** A kind whose structured output is its rendered `with` table, so a child can promise outputs from it. */
const valueKind: StepKindContribution = {
  describe: { label: 'Value', description: 'Answers its with table.', icon: 'check', fields: [], output: { description: 'Its with table.', schema: { type: 'object' } } },
  handler: async (ctx) => ({ status: 'done', structured: ctx.def.with ?? {} }),
}

const boot = (options: BootOptions = {}) => bootService({
  ...options,
  plugins: (workflows) => {
    workflows.register('test:value', valueKind)
    return []
  },
})

const value = (id: string, table: string, extra = '') => `
[[steps]]
id = "${id}"
name = "Value ${id}"
kind = "test:value"
${extra}
with = ${table}
`

const child = (id: string, name: string, workflow: string, extra = '') => `
[[steps]]
id = "${id}"
name = "${name}"
kind = "workflow"
workflow = "${workflow}"
${extra}
`

const output = (name: string, from: string) => `
[[outputs]]
name = "${name}"
schema_json = '{"type":"string"}'
from = ${from}
`

const LINT = [
  'format_version = 1\nname = "Lint"\n[[inputs]]\nname = "target"\nrequired = true\n[[inputs]]\nname = "mode"\ndefault = "quick"\n',
  value('check', '{ target = "${inputs.target}", mode = "${inputs.mode}", verdict = "clean" }'),
  output('verdict', '{ step = "check", pointer = "/verdict" }'),
].join('')

const childOf = async (read: (id: string) => Promise<WorkflowRunDetail>, parent: WorkflowRunDetail) => read(parent.children[0]!.runId)

test('a workflow step runs its child in the same worktree with bound inputs, and later steps read the child’s outputs', async () => {
  const { worktree, write, start, settled, read } = await boot()
  write('lint', LINT)
  write('ship', [
    'format_version = 1\nname = "Ship"\n',
    value('prep', '{ target = "src" }'),
    child('lint', 'Lint it', 'lint', 'with = { target = { step = "prep", pointer = "/target" }, mode = { step = "prep", pointer = "/mode" } }'),
    value('report', '{ said = "${steps.lint.output}" }'),
    output('lint_verdict', '{ step = "lint", pointer = "/outputs/verdict" }'),
  ].join(''))

  const parent = await settled(await start('repo:ship'))

  expect(parent.status).toBe('done')
  expect(parent.outputs).toEqual({ lint_verdict: 'clean' })
  const lint = await childOf(read, parent)
  expect(lint).toMatchObject({
    workflowId: 'repo:lint',
    worktreeId: worktree.id,
    status: 'done',
    inputs: { target: 'src', mode: 'quick' },
    outputs: { verdict: 'clean' },
    parent: { runId: parent.id, worktreeId: worktree.id, name: 'Ship', stepId: 'lint', stepName: 'Lint it' },
    children: [],
  })
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }
  const structured = { child: { runId: lint.id, worktreeId: worktree.id, status: 'done', result: '{"target":"src","mode":"quick","verdict":"clean"}', outputs: { verdict: 'clean' }, usage }, outputs: { verdict: 'clean' } }
  expect(parent.steps[1]).toMatchObject({ stepId: 'lint', status: 'done', structured })
  expect(parent.steps[2]!.structured).toEqual({ said: JSON.stringify(structured) })
  expect(parent.parent).toBeNull()
  expect(parent.children).toEqual([{
    stepId: 'lint', key: null, runId: lint.id, worktreeId: worktree.id, name: 'Lint', status: 'done', error: null,
    result: '{"target":"src","mode":"quick","verdict":"clean"}', outputs: { verdict: 'clean' }, usage,
  }])
})

test('a workflow step runs its child in the worktree an earlier step names, and fails when that isn’t one of the project’s', async () => {
  const { svc, worktree, write, start, settled, read } = await boot()
  const project = ((await svc.get('/v1/projects')).body as Project[]).find((candidate) => candidate.id === worktree.projectId)!
  const feature = await createWorktree(svc, project, { name: 'feature' })
  write('lint', LINT)
  const ship = (id: string) => [
    'format_version = 1\nname = "Ship"\n',
    value('where', `{ worktreeId = "${id}" }`),
    child('lint', 'Lint it', 'lint', 'worktree = { step = "where", pointer = "/worktreeId" }\nwith = { target = { literal = "src" } }'),
  ].join('')
  write('ship', ship(feature.id))

  const parent = await settled(await start('repo:ship'))

  expect(parent.status).toBe('done')
  expect(await childOf(read, parent)).toMatchObject({ worktreeId: feature.id, status: 'done', parent: { worktreeId: worktree.id } })

  write('ship', ship('nope'))
  expect(await settled(await start('repo:ship'))).toMatchObject({ status: 'failed', error: "Step 'Lint it': 'nope' isn't a worktree in this project." })
})

test('a failed child fails the step and the run that started it, and nothing after it starts', async () => {
  const { log, write, start, settled, read } = await boot()
  write('lint', flow('Lint', scripted('check', 'fail = "2 problems"')))
  write('ship', flow('Ship', `${child('lint', 'Lint it', 'lint')}${scripted('deploy', 'say = "shipped"')}`))

  const parent = await settled(await start('repo:ship'))

  expect(parent.status).toBe('failed')
  expect(parent.error).toBe("Step 'Lint it': Child run 'Lint' failed: Step 'Step check': 2 problems")
  expect(parent.steps.map((s) => [s.stepId, s.status])).toEqual([['lint', 'failed'], ['deploy', 'pending']])
  expect(parent.steps[0]!.structured).toMatchObject({ child: { status: 'failed', error: "Step 'Step check': 2 problems" }, outputs: {} })
  expect(log).toEqual(['start check'])
  expect((await childOf(read, parent)).status).toBe('failed')
})

test('a child stopped at a limit fails the step too', async () => {
  const { write, start, settled } = await boot()
  write('lint', flow('Lint', scripted('check', 'rail = "too slow"')))
  write('ship', flow('Ship', child('lint', 'Lint it', 'lint')))

  const parent = await settled(await start('repo:ship'))

  expect(parent).toMatchObject({ status: 'failed', error: "Step 'Lint it': Child run 'Lint' stopped at a limit: Step 'Step check': too slow" })
})

test('a child waiting at a gate makes its parent need you, and answering it carries both on', async () => {
  const { svc, write, start, until, read } = await boot()
  write('lint', flow('Lint', `[[steps]]\nid = "ok"\nname = "Approve"\nkind = "gate-human"\n${scripted('check', 'say = "clean"')}`))
  write('ship', flow('Ship', `${child('lint', 'Lint it', 'lint')}${scripted('deploy', 'say = "shipped"')}`))

  const runId = await start('repo:ship')
  const gated = await until(runId, runIs('gated'))
  expect(gated.steps.map((s) => [s.stepId, s.status])).toEqual([['lint', 'waiting-children'], ['deploy', 'pending']])
  const lint = await childOf(read, gated)
  expect(lint.status).toBe('gated')

  expect((await svc.post(`/v1/workflow-runs/${lint.id}/gate`, { stepId: 'ok', approved: true })).status).toBe(200)
  const done = await until(runId, runIs('done'))
  expect(done.steps.map((s) => [s.stepId, s.status])).toEqual([['lint', 'done'], ['deploy', 'done']])
})

test('a gate in a grandchild reaches the root, and the root reads running again once it’s answered', async () => {
  const { svc, write, start, until, read } = await boot()
  write('inner', flow('Inner', `[[steps]]\nid = "ok"\nname = "Approve"\nkind = "gate-human"\n${scripted('wait', 'hang = true')}`))
  write('middle', flow('Middle', child('inner', 'Inner', 'inner')))
  write('outer', flow('Outer', child('middle', 'Middle', 'middle')))

  const runId = await start('repo:outer')
  const outer = await until(runId, runIs('gated'))
  const middle = await childOf(read, outer)
  const inner = await childOf(read, middle)
  expect([middle.status, inner.status]).toEqual(['gated', 'gated'])
  expect(inner.parent).toMatchObject({ runId: middle.id, stepId: 'inner' })

  await svc.post(`/v1/workflow-runs/${inner.id}/gate`, { stepId: 'ok', approved: true })
  await until(inner.id, stepIs('wait', 'running'))
  expect((await read(middle.id)).status).toBe('running')
  expect((await read(runId)).status).toBe('running')
})

test('a waiting parent holds no slot, so a child can run under a root that allows one step at a time', async () => {
  const { write, start, settled, log } = await boot()
  write('lint', flow('Lint', `${scripted('a', 'say = "one"')}${scripted('b', 'say = "two"', 'after = []')}`))
  write('ship', `format_version = 1\nname = "Ship"\nmax_concurrency = 1\n${child('lint', 'Lint it', 'lint')}${child('again', 'Lint again', 'lint', 'after = []')}`)

  const parent = await settled(await start('repo:ship'))

  expect(parent.status).toBe('done')
  expect(parent.children).toHaveLength(2)
  expect(log).toHaveLength(4)
})

test('children start from the tree frozen when the root started, whatever the file says by then', async () => {
  const { svc, write, start, until, read } = await boot()
  write('lint', flow('Lint', scripted('check', 'say = "as it was"')))
  write('ship', flow('Ship', `[[steps]]\nid = "ok"\nname = "Approve"\nkind = "gate-human"\n${child('lint', 'Lint it', 'lint')}`))

  const runId = await start('repo:ship')
  await until(runId, runIs('gated'))
  write('lint', flow('Lint', scripted('changed', 'say = "as it is now"')))
  await svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId: 'ok', approved: true })

  const parent = await until(runId, runIs('done'))
  const lint = await childOf(read, parent)
  expect(lint.steps.map((s) => [s.stepId, s.result])).toEqual([['check', 'as it was']])
})

test('a restart leaves a waiting parent on its child, and the child’s finish settles it without starting another', async () => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  first.write('lint', flow('Lint', `[[steps]]\nid = "ok"\nname = "Approve"\nkind = "gate-human"\n${scripted('check', 'say = "clean"')}`))
  first.write('ship', flow('Ship', child('lint', 'Lint it', 'lint')))
  const runId = await first.start('repo:ship')
  const lintId = (await childOf(first.read, await first.until(runId, runIs('gated')))).id
  await first.svc.close()

  const second = await boot({ dataDir, home: first.home })
  await second.svc.post(`/v1/workflow-runs/${lintId}/gate`, { stepId: 'ok', approved: true })
  const parent = await second.until(runId, runIs('done'))
  expect(parent.children.map((c) => c.runId)).toEqual([lintId])
  expect((await second.svc.get(`/v1/worktrees/${first.worktree.id}/workflow-runs`)).body).toHaveLength(2)
})

test('child workflows that are unknown, unreadable, in a cycle, too deep or given the wrong inputs make the workflow “Can’t read”', async () => {
  const { svc, worktree, write } = await boot()
  write('lint', LINT)
  write('broken', 'format_version = 1\nname = "Broken"\n')
  write('ghost', flow('Ghost', child('run', 'Run', 'nowhere')))
  write('bad', flow('Bad', child('run', 'Run', 'broken')))
  write('loop-a', flow('Loop A', child('run', 'Run B', 'loop-b')))
  write('loop-b', flow('Loop B', child('run', 'Run A', 'loop-a')))
  write('self', flow('Self', child('run', 'Run me', 'repo:self')))
  write('d4', flow('D4', scripted('x', 'say = "deep"')))
  write('d3', flow('D3', child('run', 'Run', 'd4')))
  write('d2', flow('D2', child('run', 'Run', 'd3')))
  write('d1', flow('D1', child('run', 'Run', 'd2')))
  write('d0', flow('D0', child('run', 'Run', 'd1')))
  write('inputs', flow('Inputs', child('run', 'Lint it', 'lint', 'with = { colour = { literal = "red" } }')))
  write('binding', flow('Binding', child('run', 'Lint it', 'lint', 'with = { target = { step = "nowhere" } }')))
  const lintIt = 'with = { target = { literal = "src" } }'
  write('both', flow('Both', child('run', 'Lint it', 'lint', `isolation = "worktree"\nworktree = { step = "nowhere" }\n${lintIt}`)))
  write('where', flow('Where', child('run', 'Lint it', 'lint', `worktree = { literal = "abc" }\n${lintIt}`)))
  write('scripted', flow('Scripted', scripted('x', 'say = "hi"').replace('[steps.with]', 'worktree = { literal = "abc" }\n[steps.with]')))

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing

  expect(workflows.map((w) => w.id).sort()).toEqual(['repo:d1', 'repo:d2', 'repo:d3', 'repo:d4', 'repo:lint'])
  expect(Object.fromEntries(errors.map((e) => [e.id, e.message.split('\n')]))).toEqual({
    'repo:broken': ['no [[steps]] declared'],
    'repo:binding': ["step 'Lint it' input 'target' references unknown step 'nowhere'"],
    'repo:both': [
      "step 'Lint it' worktree references unknown step 'nowhere'",
      "step 'Lint it' can't run its child both in a new worktree and in the one it names",
    ],
    'repo:where': ["step 'Lint it' worktree can't read a literal here"],
    'repo:scripted': ["step 'Step x' is a 'test:scripted' step, which can't run in a worktree it names"],
    'repo:ghost': ["step 'Run' runs unknown workflow 'nowhere'"],
    'repo:bad': ["step 'Run' runs workflow 'broken', which can't be read"],
    'repo:loop-a': ["workflows can't run each other in a cycle: Loop A → Loop B → Loop A"],
    'repo:loop-b': ["workflows can't run each other in a cycle: Loop B → Loop A → Loop B"],
    'repo:self': ["workflows can't run each other in a cycle: Self → Self"],
    'repo:d0': ["workflow 'D0' nests child workflows more than 3 deep: D0 → D1 → D2 → D3 → D4"],
    'repo:inputs': [
      "step 'Lint it' gives 'Lint' input 'colour', which it doesn't declare",
      "step 'Lint it' doesn't give 'Lint' its required input 'target'",
    ],
  })
  const refused = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:loop-a' })
  expect(refused.status).toBe(400)
  expect(refused.body).toMatchObject({ error: 'workflow_unreadable' })
})

test('a bound input the child can’t take fails the step before any child starts', async () => {
  const { write, start, settled } = await boot()
  write('lint', LINT)
  write('ship', flow('Ship', `${value('prep', '{ target = 3 }')}${child('lint', 'Lint it', 'lint', 'with = { target = { step = "prep", pointer = "/target" } }')}`))

  const parent = await settled(await start('repo:ship'))

  expect(parent).toMatchObject({ status: 'failed', error: "Step 'Lint it': input 'target' must be a string", children: [] })
})

test('a child run names the root of its tree in its detail, in lists, and in the events its run and steps send', async () => {
  const { svc, worktree, write, start, settled, read } = await boot()
  write('inner', flow('Inner', scripted('x', 'say = "deep"')))
  write('middle', flow('Middle', child('inner', 'Inner', 'inner')))
  write('outer', flow('Outer', child('middle', 'Middle', 'middle')))
  const events = await svc.events()

  const outer = await settled(await start('repo:outer'))

  const middle = await childOf(read, outer)
  const inner = await childOf(read, middle)
  expect(outer.rootRunId).toBeUndefined()
  expect([middle.rootRunId, inner.rootRunId]).toEqual([outer.id, outer.id])
  const listed = (await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body as WorkflowRun[]
  expect(listed.map((run) => [run.id, run.rootRunId ?? null])).toEqual([[inner.id, outer.id], [middle.id, outer.id], [outer.id, null]])
  const sent = (channel: string, runId: string) => events.received.filter((m) => m.channel === channel && (m.payload as { runId: string }).runId === runId).map((m) => m.payload)
  expect(sent('workflows:step-changed', inner.id)).toContainEqual({ runId: inner.id, rootRunId: outer.id, stepId: 'x', status: 'done' })
  expect(sent('workflows:run-changed', inner.id)).toContainEqual({ worktreeId: worktree.id, runId: inner.id, rootRunId: outer.id, status: 'done' })
  expect(sent('workflows:run-changed', outer.id)).toContainEqual({ worktreeId: worktree.id, runId: outer.id, rootRunId: outer.id, status: 'done' })
  events.close()
})
