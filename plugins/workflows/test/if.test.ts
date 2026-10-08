import { expect, test } from 'vitest'
import { promptsReceived } from '@gouda/plugin-agents/test/support.ts'
import type { WorkflowListing } from '../src/contract.ts'
import { boot, flow, scripted, statuses } from './support.ts'

const check = (condition: string, branches = 'true = "ship"\notherwise = "hold"', extra = '') => `
[[steps]]
id = "check"
name = "Check"
kind = "if"
condition = ${condition}
${extra}
[steps.branches]
${branches}
`

const branches = scripted('ship', 'say = "shipped"', 'after = ["check"]') + scripted('hold', 'say = "held"', 'after = ["check"]')
  + scripted('only-hold', 'say = "after hold"', 'after = ["hold"]') + scripted('either', 'say = "joined"', 'after = ["ship", "hold"]')

const inputs = `
[[inputs]]
name = "target"
default = "main"
`

test('a condition that holds runs the true branch and skips otherwise, with everything only it led to', async () => {
  const { write, start, settled, log } = await boot()
  const id = write('release', flow('Release', inputs + check(`{ all = [{ left = { input = "target" }, op = "eq", right = { literal = "main" } }, { left = { input = "target" }, op = "present" }] }`, undefined, 'after = []') + branches))

  const run = await settled(await start(id))

  expect(run.status).toBe('done')
  expect(statuses(run)).toEqual([['check', 'done'], ['ship', 'done'], ['hold', 'skipped'], ['only-hold', 'skipped'], ['either', 'done']])
  expect(run.steps[0]!.structured).toEqual({
    matched: true,
    verdict: 'true',
    checks: [
      { op: 'eq', left: { from: 'inputs.target', value: 'main' }, right: { from: null, value: 'main' }, matched: true },
      { op: 'present', left: { from: 'inputs.target', value: 'main' }, matched: true },
    ],
  })
  expect(log.map((line) => line.split(' after ')[0])).toEqual(['start ship', 'start either'])
})

test('a condition that fails runs otherwise and skips true', async () => {
  const { write, start, settled } = await boot()
  const id = write('release', flow('Release', inputs + check(`{ left = { input = "target" }, op = "eq", right = { literal = "main" } }`, undefined, 'after = []') + branches))

  const run = await settled(await start(id, { target: 'develop' }))

  expect(run.status).toBe('done')
  expect(statuses(run)).toEqual([['check', 'done'], ['ship', 'skipped'], ['hold', 'done'], ['only-hold', 'done'], ['either', 'done']])
  expect(run.steps[0]!.structured).toMatchObject({ matched: false, verdict: 'otherwise' })
})

test('reads an earlier step’s structured value, without coercing it', async () => {
  const { write, start, settled, agentState } = await boot({ agents: true })
  const tests = `
[[steps]]
id = "tests"
name = "Tests"
prompt = 'json {"failed":"0"}'
schema_json = '{"type":"object"}'
`
  const id = write('tests', flow('Tests', tests + check(`{ left = { step = "tests", pointer = "/failed" }, op = "eq", right = { literal = 0 } }`, undefined, 'after = ["tests"]') + branches))

  const run = await settled(await start(id))

  expect(run.status).toBe('done')
  expect(statuses(run).slice(0, 4)).toEqual([['tests', 'done'], ['check', 'done'], ['ship', 'skipped'], ['hold', 'done']])
  expect(run.steps[1]!.structured).toMatchObject({ matched: false, checks: [{ left: { from: 'tests/failed', value: '0' }, right: { value: 0 } }] })
  expect(promptsReceived(agentState)).toHaveLength(1)
})

test('a missing value fails the step and the run, and neither branch runs', async () => {
  const { write, start, settled, log } = await boot()
  const optional = `
[[inputs]]
name = "target"
`
  const id = write('release', flow('Release', optional + check(`{ left = { input = "target" }, op = "eq", right = { literal = "main" } }`, undefined, 'after = []') + branches))

  const run = await settled(await start(id))

  expect(run.status).toBe('failed')
  const error = "Comparing inputs.target with \"main\": the left value is missing. Test it with 'missing' or 'present', or give it a fallback."
  expect(run.steps[0]).toMatchObject({ status: 'failed', error })
  expect(run.error).toBe(`Step 'Check': ${error}`)
  expect(statuses(run).slice(1).every(([, status]) => status === 'pending')).toBe(true)
  expect(log).toEqual([])
})

test('an if whose condition or branches are wrong is a file that can’t be read', async () => {
  const { svc, worktree, write } = await boot()
  const target = scripted('ship', 'say = "x"', 'after = ["check"]')
  write('bare', flow('Bare', check('{ all = [] }', 'true = "ship"', 'after = []') + target))
  write('beside', flow('Beside', scripted('ship', 'say = "x"', 'after = []') + scripted('hold', 'say = "x"', 'after = []')
    + check('{ left = { step = "ship" }, op = "present" }', undefined, 'after = []')))
  write('loose', flow('Loose', check('{ left = { literal = 1 }, op = "gt" }', 'true = "ship"\notherwise = "ship"\nmaybe = "ship"', 'after = []') + target))

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing

  expect(workflows).toEqual([])
  expect(Object.fromEntries(errors.map((error) => [error.id, error.message.split('\n')]))).toEqual({
    'repo:bare': ["step 'Check' condition all must list at least one condition", "step 'Check' needs a 'otherwise' branch"],
    'repo:beside': [
      "step 'Check' condition left references 'ship', which is not one of its predecessors",
      "step 'Check' branch 'true' target 'ship' does not wait on step 'Check'",
      "step 'Check' branch 'otherwise' target 'hold' does not wait on step 'Check'",
    ],
    'repo:loose': ["step 'Check' condition 'gt' needs a right side", "step 'Check' branch 'maybe' must be 'true' or 'otherwise'"],
  })
})

test('an if takes no slot, so it settles while every slot is busy', async () => {
  const { write, start, until, read, svc } = await boot()
  const id = write('busy', flow('Busy', 'max_concurrency = 1\n' + inputs
    + scripted('long', 'hang = true', 'after = []')
    + check(`{ left = { input = "target" }, op = "present" }`, undefined, 'after = []')
    + scripted('ship', 'say = "x"', 'after = ["check"]') + scripted('hold', 'say = "x"', 'after = ["check"]')))

  const runId = await start(id)
  await until(runId, (run) => run.steps.find((s) => s.stepId === 'check')?.status === 'done')
  expect(statuses(await read(runId)).slice(0, 2)).toEqual([['long', 'running'], ['check', 'done']])
  await svc.post(`/v1/workflow-runs/${runId}/cancel`, {})
})
