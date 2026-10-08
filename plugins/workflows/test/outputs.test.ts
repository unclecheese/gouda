import { expect, test } from 'vitest'
import type { JsonValue, StepKindContribution, WorkflowBinding, WorkflowListing } from '../src/contract.ts'
import { MISSING, readBinding } from '../src/server/bindings.ts'
import { boot as bootService, flow, scripted } from './support.ts'

/**
 * Reads its `with.value` binding against the run's inputs and its predecessors' structured outputs,
 * and answers what it read. Its validator holds the binding to the step's predecessors.
 */
const boundKind: StepKindContribution = {
  describe: { label: 'Bound', description: 'Reads a binding.', icon: 'check', fields: [], output: { description: 'What it read.' } },
  validate: (step, { label, bindingProblems }) => bindingProblems(`${label} value`, step.with?.value),
  handler: async (ctx) => {
    const value = readBinding(ctx.def.with!.value as WorkflowBinding, { inputs: ctx.inputs, steps: ctx.values })
    return value === MISSING ? { status: 'failed', error: 'value is missing' } : { status: 'done', result: value }
  },
}

const boot = () => bootService({
  agents: true,
  plugins: (workflows) => {
    workflows.register('test:bound', boundKind)
    return []
  },
})

const judge = (value: JsonValue) => `
[[steps]]
id = "judge"
name = "Judge"
prompt = 'json ${JSON.stringify(value)}'
schema_json = '{"type":"object"}'
`

const output = (name: string, schema: object, from: string, extra = '') => `
[[outputs]]
name = "${name}"
schema_json = '${JSON.stringify(schema)}'
from = ${from}
${extra}
`

test('a run’s named outputs are read from its steps’ structured values when it ends, and its detail shows them', async () => {
  const { write, start, settled } = await boot()
  write('triage', flow('Triage', [
    judge({ verdict: 'ship', files: ['a.ts', 'b.ts'], notes: { count: 2 } }),
    output('verdict', { type: 'string' }, '{ step = "judge", pointer = "/verdict" }'),
    output('first_file', { type: 'string' }, '{ step = "judge", pointer = "/files/0" }'),
    output('report', { type: 'object' }, '{ step = "judge" }'),
    output('owner', { type: 'string' }, '{ step = "judge", pointer = "/owner" }', 'required = false'),
    output('reviewer', { type: 'string' }, '{ step = "judge", pointer = "/reviewer", fallback = "nobody" }'),
    '[[steps]]\nid = "next"\nname = "Next"\nprompt = "echo ${steps.judge.output}"\ninputs = "template"\n',
  ].join('')))

  const run = await settled(await start('repo:triage'))

  expect(run.status).toBe('done')
  expect(run.outputs).toEqual({
    verdict: 'ship',
    first_file: 'a.ts',
    report: { verdict: 'ship', files: ['a.ts', 'b.ts'], notes: { count: 2 } },
    reviewer: 'nobody',
  })
  expect(run.steps[1]).toMatchObject({ status: 'done', result: '{"verdict":"ship","files":["a.ts","b.ts"],"notes":{"count":2}}' })
})

test('a run without outputs has none, and its runs list stays the same shape', async () => {
  const { svc, worktree, write, start, settled } = await boot()
  write('plain', flow('Plain', judge({ verdict: 'ship' })))

  const run = await settled(await start('repo:plain'))

  expect(run).toMatchObject({ status: 'done', outputs: null })
  const [listed] = (await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body as Record<string, unknown>[]
  expect(listed).not.toHaveProperty('outputs')
})

test('a missing required output fails the run, naming it', async () => {
  const { write, start, settled } = await boot()
  write('triage', flow('Triage', judge({ verdict: 'ship' }) + output('owner', { type: 'string' }, '{ step = "judge", pointer = "/owner" }')))

  const run = await settled(await start('repo:triage'))

  expect(run).toMatchObject({ status: 'failed', error: "Output 'owner' is missing.", outputs: null })
  expect(run.steps.map((s) => s.status)).toEqual(['done'])
})

test('a required output that doesn’t match its schema fails the run, and an optional one is left out', async () => {
  const { write, start, settled } = await boot()
  write('loose', flow('Loose', judge({ verdict: 'ship', count: '3' }) + output('count', { type: 'number' }, '{ step = "judge", pointer = "/count" }', 'required = false')))
  write('strict', flow('Strict', judge({ verdict: 'ship', count: '3' }) + output('count', { type: 'number' }, '{ step = "judge", pointer = "/count" }')))

  expect(await settled(await start('repo:loose'))).toMatchObject({ status: 'done', outputs: {} })
  const strict = await settled(await start('repo:strict'))
  expect(strict.status).toBe('failed')
  expect(strict.error).toMatch(/^Output 'count' doesn't match its schema: .*number/)
})

test('a step reads a binding from its inputs and from a predecessor’s structured output', async () => {
  const { write, start, settled } = await boot()
  const bound = (id: string, binding: string, after = '"judge"') => `[[steps]]\nid = "${id}"\nname = "${id}"\nkind = "test:bound"\nafter = [${after}]\nwith = { value = ${binding} }\n`
  write('bound', [
    'format_version = 1\nname = "Bound"\n[[inputs]]\nname = "issue"\n',
    judge({ verdict: 'ship', files: ['a.ts'] }),
    bound('file', '{ step = "judge", pointer = "/files/0" }'),
    bound('issue', '{ input = "issue" }'),
    bound('count', '{ step = "judge", pointer = "/files", as = "json-text" }'),
  ].join(''))

  const run = await settled(await start('repo:bound', { issue: 'GOU-73' }))

  expect(run.status).toBe('done')
  expect(run.steps.map((s) => [s.stepId, s.result])).toEqual([
    ['judge', expect.any(String)], ['file', 'a.ts'], ['issue', 'GOU-73'], ['count', '["a.ts"]'],
  ])
})

test('bad bindings and outputs make the workflow “Can’t read”, with each reason', async () => {
  const { svc, worktree, write } = await boot()
  const bound = (id: string, binding: string, after = '"judge"') => `[[steps]]\nid = "${id}"\nname = "${id}"\nkind = "test:bound"\nafter = [${after}]\nwith = { value = ${binding} }\n`
  write('bad', [
    'format_version = 1\nname = "Bad"\n',
    judge({ verdict: 'ship' }),
    scripted('plain', 'say = "hi"', 'after = []'),
    bound('early', '{ step = "late" }', '"judge"'),
    bound('late', '{ step = "judge" }'),
    bound('loose', '{ step = "plain" }', '"plain"'),
    bound('proto', '{ step = "judge", pointer = "/__proto__/x" }'),
    bound('item', '{ item = "/key" }'),
    output('from_plain', { type: 'string' }, '{ step = "plain" }'),
    output('from_input', { type: 'string' }, '{ input = "issue" }'),
    output('ghost', { type: 'string' }, '{ step = "ghost" }'),
    output('bad name', { type: 'string' }, '{ step = "judge" }'),
    output('no_schema', { type: 'nonsense' }, '{ step = "judge" }'),
  ].join(''))

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing

  expect(workflows).toEqual([])
  expect(errors).toHaveLength(1)
  expect(errors[0]!.message.split('\n')).toEqual([
    "step 'early' value references 'late', which is not one of its predecessors",
    "step 'loose' value references 'plain', which has no structured output",
    "step 'proto' value pointer '/__proto__/x' is not a valid JSON pointer",
    "step 'item' value can't read an item here",
    "output 'from_plain' from references 'plain', which has no structured output",
    "output 'from_input' from can't read an input here",
    "output 'ghost' from references unknown step 'ghost'",
    "output 4 has an invalid name 'bad name'",
    "output 'no_schema' schema is not a JSON schema Gouda can check",
  ])
})

test('a decision’s verdict is structured output a binding can read', async () => {
  const { svc, worktree, write } = await boot()
  write('route', [
    'format_version = 1\nname = "Route"\n',
    '[[steps]]\nid = "route"\nname = "Route"\nkind = "decide"\nprompt = "decide"\nbranches = { default = "done" }\n',
    '[[steps]]\nid = "done"\nname = "Done"\nprompt = "echo ok"\n',
    output('verdict', { type: 'string' }, '{ step = "route", pointer = "/verdict" }'),
  ].join(''))

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(errors).toEqual([])
  expect(workflows[0]!.outputs).toEqual([{ name: 'verdict', schema: { type: 'string' }, from: { step: 'route', pointer: '/verdict' } }])
})
