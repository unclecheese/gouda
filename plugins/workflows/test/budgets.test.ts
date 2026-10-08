import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { NO_USAGE } from '@gouda/plugin-agents/contract/turns.ts'
import { promptsReceived } from '@gouda/plugin-agents/test/support.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { WorkflowListing } from '../src/contract.ts'
import { boot, flow, scripted, tempFolder } from './support.ts'

test('a workflow and its agent, decide and ci-loop steps read their budgets', async () => {
  const { svc, worktree, write } = await boot()
  write('capped', `
format_version = 1
name = "Capped"

[budget]
max_cost_usd = 1.5
max_turns = 10
max_input_tokens = 50000
max_output_tokens = 8000

[[steps]]
id = "plan"
prompt = "Plan it"
budget = { max_cost_usd = 0.5, max_turns = 2 }

[[steps]]
id = "judge"
kind = "decide"
prompt = "Ship?"
branches = { default = "fix" }
budget = { max_output_tokens = 100 }

[[steps]]
id = "fix"
kind = "ci-loop"
budget = { max_input_tokens = 1000 }
`)

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(errors).toEqual([])
  expect(workflows[0]!.budget).toEqual({ maxCostUsd: 1.5, maxTurns: 10, maxInputTokens: 50000, maxOutputTokens: 8000 })
  expect(workflows[0]!.steps.map((step) => step.budget)).toEqual([{ maxCostUsd: 0.5, maxTurns: 2 }, { maxOutputTokens: 100 }, { maxInputTokens: 1000 }])
})

test('a budget with a limit that isn’t one, a key it doesn’t know, or on a step that asks no agent is an error row', async () => {
  const { svc, worktree, write } = await boot()
  write('bad', `
format_version = 1
name = "Bad"

[budget]
max_cost_usd = 0
max_turns = 1.5
max_tokens = 10

[[steps]]
id = "plan"
prompt = "Plan it"
budget = { max_input_tokens = -1, max_output_tokens = "lots" }

[[steps]]
id = "wait"
kind = "gate-human"
budget = { max_turns = 1 }

[[steps]]
id = "odd"
prompt = "Odd"
budget = 3
`)

  const { errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing
  expect(errors.map((error) => error.message.split('\n'))).toEqual([[
    'budget max_cost_usd must be a positive number',
    'budget max_turns must be a positive integer',
    'budget cannot take max_tokens',
    "step 'plan' budget max_input_tokens must be a positive integer",
    "step 'plan' budget max_output_tokens must be a positive integer",
    "step 'wait' is a 'gate-human' step, which cannot take a budget",
    "step 'odd' budget must be a table",
  ]])
})

// Every turn the fake agent ends spends this much.
const SPEND = { FAKE_AGENT_USAGE: JSON.stringify({ input: 1000, output: 400, cost: 0.25 }) }

const agentStep = (id: string, prompt: string, extra = '') => `
[[steps]]
id = "${id}"
name = "Step ${id}"
prompt = "${prompt}"
${extra}
`

const THREE = agentStep('a', 'echo one') + agentStep('b', 'echo two') + agentStep('c', 'echo three')

// Each prompt's first line, without the upstream outputs that follow it.
const sent = (agentState: string) => promptsReceived(agentState).map((p) => p.text.split('\n')[0])

// What two turns spend exactly, and how that reads at the rail; then a limit one and a half turns cross, and how that reads.
const MEASURES = [
  { measure: 'cost', key: 'max_cost_usd', reached: '0.5', reads: '$0.50 of $0.50', crossed: '0.4', over: '$0.50 of $0.40' },
  { measure: 'turns', key: 'max_turns', reached: '2', reads: '2 of 2 turns' },
  { measure: 'input tokens', key: 'max_input_tokens', reached: '2000', reads: '2,000 of 2,000 input tokens', crossed: '1500', over: '2,000 of 1,500 input tokens' },
  { measure: 'output tokens', key: 'max_output_tokens', reached: '800', reads: '800 of 800 output tokens', crossed: '600', over: '800 of 600 output tokens' },
]
const CROSSABLE = MEASURES.filter((m) => m.crossed) as Required<(typeof MEASURES)[number]>[]
// Limits one turn crosses, and how that reads.
const ONE_TURN_OVER = [
  { measure: 'cost', key: 'max_cost_usd', crossed: '0.2', over: '$0.25 of $0.20' },
  { measure: 'input tokens', key: 'max_input_tokens', crossed: '500', over: '1,000 of 500 input tokens' },
  { measure: 'output tokens', key: 'max_output_tokens', crossed: '300', over: '400 of 300 output tokens' },
]

describe('a run budget', () => {
  test.each(MEASURES)('refuses the turn after $measure reach the limit, before Claude is asked', async ({ key, reached, reads }) => {
    const { agentState, write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
    write('capped', flow('Capped', `[budget]\n${key} = ${reached}\n${THREE}`))

    const run = await settled(await start('repo:capped'))

    expect(run.status).toBe('safety-rail')
    expect(run.error).toBe(`Step 'Step c': Run budget reached: ${reads}.`)
    expect(run.steps.map((s) => [s.stepId, s.status, s.usage.turns])).toEqual([['a', 'done', 1], ['b', 'done', 1], ['c', 'safety-rail', 0]])
    expect(run.steps[2]!.error).toBe(`Run budget reached: ${reads}.`)
    expect(sent(agentState)).toEqual(['echo one', 'echo two'])
  })

  test.each(CROSSABLE)('stops the step whose turn takes $measure over the limit', async ({ key, crossed, over }) => {
    const { agentState, write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
    write('capped', flow('Capped', `[budget]\n${key} = ${crossed}\n${THREE}`))

    const run = await settled(await start('repo:capped'))

    expect(run.status).toBe('safety-rail')
    expect(run.steps.map((s) => [s.stepId, s.status])).toEqual([['a', 'done'], ['b', 'safety-rail'], ['c', 'pending']])
    expect(run.steps[1]).toMatchObject({ error: `Run budget reached: ${over}.`, result: 'two', sessionId: expect.any(String) })
    expect(sent(agentState)).toEqual(['echo one', 'echo two'])
  })

  test('counts a turn still running, so a step beside it can’t start one past the limit', async () => {
    const { agentState, write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
    write('capped', flow('Capped', `max_concurrency = 2\n[budget]\nmax_turns = 1\n${agentStep('a', 'wait', 'after = []')}${agentStep('b', 'echo two', 'after = []')}`))

    const run = await settled(await start('repo:capped'))

    expect(run.status).toBe('safety-rail')
    expect(run.steps[1]).toMatchObject({ status: 'safety-rail', error: 'Run budget reached: 1 of 1 turn.' })
    expect(sent(agentState)).not.toContain('echo two')
  })
})

test('a retry is refused while the run budget is spent, and the run stays where it stopped', async () => {
  const { svc, agentState, write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
  write('capped', flow('Capped', `[budget]\nmax_cost_usd = 0.25\n${agentStep('a', 'echo one')}${agentStep('b', 'echo two')}`))
  const runId = await start('repo:capped')
  expect((await settled(runId)).steps[1]).toMatchObject({ status: 'safety-rail', error: 'Run budget reached: $0.25 of $0.25.' })

  const res = await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b' })

  expect(res.status).toBe(409)
  expect(JSON.stringify(res.body)).toContain('Run budget reached: $0.25 of $0.25.')
  expect((await svc.get(`/v1/workflow-runs/${runId}`)).body).toMatchObject({ status: 'safety-rail' })
  expect(sent(agentState)).toEqual(['echo one'])
})

describe('a step budget', () => {
  test.each(ONE_TURN_OVER)('stops the step once its turn takes $measure over', async ({ key, crossed, over }) => {
    const { write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
    write('capped', flow('Capped', agentStep('a', 'echo one', `budget = { ${key} = ${crossed} }`) + agentStep('b', 'echo two')))

    const run = await settled(await start('repo:capped'))

    expect(run.status).toBe('safety-rail')
    expect(run.steps.map((s) => [s.stepId, s.status])).toEqual([['a', 'safety-rail'], ['b', 'pending']])
    expect(run.steps[0]!.error).toBe(`Step budget reached: ${over}.`)
  })

  test('applies to each attempt, so a retry starts the step’s spend again', async () => {
    const { svc, agentState, write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
    write('capped', flow('Capped', agentStep('a', 'fail', 'budget = { max_turns = 1 }')))
    const runId = await start('repo:capped')
    expect((await settled(runId)).status).toBe('failed')

    const res = await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a', prompt: 'echo fixed' })
    expect(res.status).toBe(200)
    const run = await settled(runId)

    expect(run.steps[0]).toMatchObject({ status: 'done', result: 'fixed', usage: { turns: 2 }, attemptUsage: { turns: 1 } })
    expect(sent(agentState)).toEqual(['fail', 'echo fixed'])
  })

  test('holds only its own step, and the run’s other steps spend on', async () => {
    const { write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
    write('capped', flow('Capped', agentStep('a', 'echo one', 'budget = { max_cost_usd = 0.25 }') + agentStep('b', 'echo two') + agentStep('c', 'echo three')))

    const run = await settled(await start('repo:capped'))

    expect(run.status).toBe('done')
    expect(run.usage.costUsd).toBe(0.75)
  })

  test('caps a decision’s turn as it does an agent’s', async () => {
    const { write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
    write('capped', flow('Capped', `
[[steps]]
id = "judge"
name = "Judge"
kind = "decide"
prompt = 'json {"verdict":"ship"}'
branches = { default = "ship" }
budget = { max_output_tokens = 100 }
${agentStep('ship', 'echo shipped')}`))

    const run = await settled(await start('repo:capped'))

    expect(run.steps.map((s) => [s.stepId, s.status])).toEqual([['judge', 'safety-rail'], ['ship', 'pending']])
    expect(run.steps[0]!.error).toBe('Step budget reached: 400 of 100 output tokens.')
  })
})

const childStep = (id: string, workflow: string) => `
[[steps]]
id = "${id}"
name = "Run ${workflow}"
kind = "workflow"
workflow = "${workflow}"
`

test('what a turn turns out to have spent once it has ended adds to its step, every run above, and their budgets', async () => {
  const { agentState, write, start, settled, read } = await boot({ agents: true, agentEnv: { ...SPEND, FAKE_AGENT_LATE_COST: '0.1' } })
  write('kid', flow('Kid', `${agentStep('b', 'echo two')}${scripted('pause', 'delayMs = 300')}${agentStep('c', 'echo three')}`))
  write('root', flow('Root', `[budget]\nmax_cost_usd = 0.3\n${childStep('kid', 'kid')}`))

  const root = await settled(await start('repo:root'))

  const kid = await read(root.children[0]!.runId)
  expect(kid.steps.map((s) => [s.stepId, s.status])).toEqual([['b', 'done'], ['pause', 'done'], ['c', 'safety-rail']])
  expect(kid.steps[2]!.error).toBe("Run 'Root' budget reached: $0.35 of $0.30.")
  expect(kid.steps[0]!.usage.costUsd).toBeCloseTo(0.35, 6)
  expect(root.usage.costUsd).toBeCloseTo(0.35, 6)
  expect(root.steps[0]!.usage.costUsd).toBeCloseTo(0.35, 6)
  expect(sent(agentState)).toEqual(['echo two'])
})

test('a step whose turn takes it over a limit stops at the rail with what the turn put out, and a child stopped so reports its outputs', async () => {
  const { write, start, settled, read } = await boot({ agents: true, agentEnv: SPEND })
  write('kid', flow('Kid', `${agentStep('b', 'json {\\"file\\":\\"b.txt\\"}', `schema_json = '{"type":"object"}'\nbudget = { max_cost_usd = 0.2 }`)}
[[outputs]]
name = "file"
schema_json = '{"type":"string"}'
from = { step = "b", pointer = "/file" }
`))
  write('root', flow('Root', childStep('kid', 'kid')))

  const root = await settled(await start('repo:root'))

  const kid = await read(root.children[0]!.runId)
  expect(kid.steps[0]).toMatchObject({ status: 'safety-rail', error: 'Step budget reached: $0.25 of $0.20.', structured: { file: 'b.txt' }, result: expect.stringContaining('b.txt') })
  expect(kid).toMatchObject({ status: 'safety-rail', outputs: { file: 'b.txt' } })
  expect(root.children[0]!.outputs).toEqual({ file: 'b.txt' })
  expect(root.steps[0]).toMatchObject({ status: 'failed', structured: { child: { status: 'safety-rail', outputs: { file: 'b.txt' } } } })
})

describe('a tree of runs', () => {
  test('adds each child run’s spend to every run above it and to the step that started it', async () => {
    const { write, start, settled, read } = await boot({ agents: true, agentEnv: SPEND })
    write('leaf', flow('Leaf', agentStep('c', 'echo three')))
    write('mid', flow('Mid', agentStep('b', 'echo two') + childStep('leaf', 'leaf')))
    write('root', flow('Root', agentStep('a', 'echo one') + childStep('mid', 'mid')))

    const root = await settled(await start('repo:root'))
    const mid = await read(root.children[0]!.runId)
    const leaf = await read(mid.children[0]!.runId)

    expect(root.status).toBe('done')
    expect([root.usage, mid.usage, leaf.usage].map((u) => [u.turns, u.costUsd, u.inputTokens, u.outputTokens])).toEqual([[3, 0.75, 3000, 1200], [2, 0.5, 2000, 800], [1, 0.25, 1000, 400]])
    expect(root.steps.map((s) => [s.stepId, s.usage.turns])).toEqual([['a', 1], ['mid', 2]])
    expect(root.children[0]!.usage.turns).toBe(2)
    expect(mid.steps.map((s) => [s.stepId, s.usage.turns])).toEqual([['b', 1], ['leaf', 1]])
  })

  test('a root’s budget refuses a grandchild’s turn once the tree has reached it', async () => {
    const { agentState, write, start, settled, read } = await boot({ agents: true, agentEnv: SPEND })
    write('leaf', flow('Leaf', agentStep('c', 'echo three') + agentStep('d', 'echo four')))
    write('mid', flow('Mid', agentStep('b', 'echo two') + childStep('leaf', 'leaf')))
    write('root', flow('Root', `[budget]\nmax_turns = 3\n${agentStep('a', 'echo one')}${childStep('mid', 'mid')}`))

    const root = await settled(await start('repo:root'))
    const mid = await read(root.children[0]!.runId)
    const leaf = await read(mid.children[0]!.runId)

    expect(leaf.status).toBe('safety-rail')
    expect(leaf.steps.map((s) => [s.stepId, s.status])).toEqual([['c', 'done'], ['d', 'safety-rail']])
    expect(leaf.steps[1]!.error).toBe("Run 'Root' budget reached: 3 of 3 turns.")
    expect(root.status).toBe('failed')
    expect(root.usage.turns).toBe(3)
    expect(sent(agentState)).toEqual(['echo one', 'echo two', 'echo three'])
  })

  test('a parent’s budget stops a child’s step whose turn takes the tree over it', async () => {
    const { write, start, settled, read } = await boot({ agents: true, agentEnv: SPEND })
    write('kid', flow('Kid', agentStep('b', 'echo two') + agentStep('c', 'echo three')))
    write('root', flow('Root', `[budget]\nmax_cost_usd = 0.4\n${agentStep('a', 'echo one')}${childStep('kid', 'kid')}`))

    const root = await settled(await start('repo:root'))
    const kid = await read(root.children[0]!.runId)

    expect(kid.steps.map((s) => [s.stepId, s.status])).toEqual([['b', 'safety-rail'], ['c', 'pending']])
    expect(kid.steps[0]).toMatchObject({ error: "Run 'Root' budget reached: $0.50 of $0.40.", result: 'two' })
  })

  test('a child’s own budget holds it inside a looser one above it', async () => {
    const { agentState, write, start, settled, read } = await boot({ agents: true, agentEnv: SPEND })
    write('kid', flow('Kid', `[budget]\nmax_turns = 1\n${agentStep('b', 'echo two')}${agentStep('c', 'echo three')}`))
    write('root', flow('Root', `[budget]\nmax_turns = 10\n${agentStep('a', 'echo one')}${childStep('kid', 'kid')}`))

    const root = await settled(await start('repo:root'))
    const kid = await read(root.children[0]!.runId)

    expect(kid.steps[1]).toMatchObject({ status: 'safety-rail', error: 'Run budget reached: 1 of 1 turn.' })
    expect(sent(agentState)).toEqual(['echo one', 'echo two'])
  })

  test('a child’s budget counts only its own tree, not what the run above it spent', async () => {
    const { write, start, settled, read } = await boot({ agents: true, agentEnv: SPEND })
    write('kid', flow('Kid', `[budget]\nmax_turns = 2\n${agentStep('b', 'echo two')}${agentStep('c', 'echo three')}`))
    write('root', flow('Root', `${agentStep('a', 'echo one')}${agentStep('z', 'echo zero')}${childStep('kid', 'kid')}`))

    const root = await settled(await start('repo:root'))
    const kid = await read(root.children[0]!.runId)

    expect(root.status).toBe('done')
    expect(kid.usage.turns).toBe(2)
  })

  test('a retry inside a child is refused while a run above it has spent its budget', async () => {
    const { svc, agentState, write, start, settled, read } = await boot({ agents: true, agentEnv: SPEND })
    write('kid', flow('Kid', agentStep('b', 'echo two') + agentStep('c', 'echo three')))
    write('root', flow('Root', `[budget]\nmax_turns = 2\n${agentStep('a', 'echo one')}${childStep('kid', 'kid')}`))
    const root = await settled(await start('repo:root'))
    const kidId = root.children[0]!.runId
    expect((await read(kidId)).steps[1]).toMatchObject({ status: 'safety-rail' })

    const res = await svc.post(`/v1/workflow-runs/${kidId}/retry`, { stepId: 'c' })

    expect(res.status).toBe(409)
    expect(JSON.stringify(res.body)).toContain("Run 'Root' budget reached: 2 of 2 turns.")
    expect(sent(agentState)).toEqual(['echo one', 'echo two'])
  })

  test('a child’s spend stays with the tree once its worktree is deleted', async () => {
    const { svc, agentState, write, start, settled } = await boot({ agents: true, agentEnv: SPEND })
    write('kid', flow('Kid', agentStep('b', 'fail')))
    write('root', flow('Root', `[budget]\nmax_turns = 1\n${childStep('kid', 'kid')}isolation = "worktree"\n`))
    const root = await settled(await start('repo:root'))
    expect(root.status).toBe('failed')
    const kidWorktree = root.children[0]!.worktreeId
    expect((await svc.post(`/v1/worktrees/${kidWorktree}/archive`, { force: true })).status).toBe(200)
    expect((await svc.del(`/v1/worktrees/${kidWorktree}`)).status).toBe(204)

    const res = await svc.post(`/v1/workflow-runs/${root.id}/retry`, { stepId: 'kid' })

    expect(res.status).toBe(409)
    expect(JSON.stringify(res.body)).toContain('Run budget reached: 1 of 1 turn.')
    expect(sent(agentState)).toEqual(['fail'])
  })
})

test('a turn that throws gives back its place under the budget', async () => {
  let calls = 0
  const agents = {
    executeTurn: async () => {
      if (++calls === 1) throw new Error('The agents plugin has not started.')
      return { status: 'ok' as const, text: 'done', structured: null, sessionId: 's1', usage: { ...NO_USAGE, turns: 1 } }
    },
    stopRunSessions: async () => {},
  }
  const { svc, write, start, settled, until } = await boot({ options: { agents } })
  write('capped', flow('Capped', `[budget]\nmax_turns = 1\n${agentStep('a', 'echo one')}`))
  const runId = await start('repo:capped')
  expect(await settled(runId)).toMatchObject({ status: 'failed', error: "Step 'Step a': The agents plugin has not started." })

  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a' })).status).toBe(200)

  expect((await until(runId, (run) => run.status === 'done')).steps[0]).toMatchObject({ result: 'done', usage: { turns: 1 } })
})

test('a restart lets go of the turns the last service reserved and never settled', async () => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  first.write('capped', flow('Capped', `[budget]\nmax_turns = 1\n${scripted('a', 'failFirst = true\nsay = "ok"')}`))
  const runId = await first.start('repo:capped')
  expect((await first.settled(runId)).status).toBe('failed')
  await first.svc.close()
  const db = new DatabaseSync(join(dataDir, 'workflows.sqlite'))
  db.prepare("INSERT INTO workflow_turns (id, root_run_id, run_id, step_id, reserved_at) VALUES ('t1', ?, ?, 'a', 0)").run(runId, runId)
  db.close()

  const second = await boot({ dataDir, home: first.home })
  await second.svc.get(`/v1/workflow-runs/${runId}`)

  expect((await second.svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a' })).status).toBe(200)
  await waitFor(async () => second.log.includes('start a'))
})
