import { expect, test } from 'vitest'
import { promptsReceived, sessionStarts } from '@gouda/plugin-agents/test/support.ts'
import type { WorkflowListing } from '../src/contract.ts'
import { boot as bootService, statuses } from './support.ts'

async function boot(agentEnv?: Record<string, string>) {
  const booted = await bootService({ agents: true, agentEnv })
  return { ...booted, write: (file: string, lines: string[]) => booted.write(file, lines.join('\n')) }
}

const step = (id: string, after: string[] | null, prompt = `echo ${id}`) =>
  ['[[steps]]', `id = "${id}"`, `name = "${id}"`, `prompt = '${prompt}'`, ...(after ? [`after = [${after.map((a) => `"${a}"`).join(', ')}]`] : [])]

const route = (verdict: string, branches: Record<string, string>, after: string[] = [], schema?: object) => [
  '[[steps]]', 'id = "route"', 'name = "Route"', 'kind = "decide"', `prompt = 'json {"verdict":"${verdict}"}'`,
  `after = [${after.map((a) => `"${a}"`).join(', ')}]`, ...(schema ? [`schema_json = '${JSON.stringify(schema)}'`] : []),
  '[steps.branches]', ...Object.entries(branches).map(([key, target]) => `${key} = "${target}"`),
]

test('a decision runs its branch and skips the other, with everything only the other led to', async () => {
  const { agentState, write, start, settled } = await boot()
  write('tree', [
    'format_version = 1', 'name = "Tree"',
    ...route('fix', { ship: 'ship', fix: 'fix' }),
    ...step('ship', ['route']),
    ...step('ship-only', ['ship']),
    ...step('fix', ['route']),
    ...step('either', ['ship', 'fix']),
  ])

  const run = await settled(await start('repo:tree'))

  expect(run.status).toBe('done')
  expect(statuses(run)).toEqual([['route', 'done'], ['ship', 'skipped'], ['ship-only', 'skipped'], ['fix', 'done'], ['either', 'done']])
  expect(run.steps[0]).toMatchObject({ structured: { verdict: 'fix' }, sessionId: expect.any(String) })
  expect(promptsReceived(agentState).map((p) => p.text.split('\n')[0])).toEqual(['json {"verdict":"fix"}', 'echo fix', 'echo either'])
  const looks = sessionStarts(agentState).map((start) => [start.meta?.claudeCode?.options?.tools, start.meta?.claudeCode?.options?.strictMcpConfig, start.mcpServers.length])
  expect(looks).toEqual([[['Read', 'Grep', 'Glob'], true, 1], [undefined, undefined, 1], [undefined, undefined, 1]])
})

test('a decision asks for a verdict and reads the output it decides on', async () => {
  const { agentState, write, start, settled } = await boot()
  write('plan', ['format_version = 1', 'name = "Plan"', ...step('plan', []), ...route('yes', { yes: 'apply' }, ['plan']), ...step('apply', ['route'])])

  const run = await settled(await start('repo:plan'))

  expect(run.status).toBe('done')
  const asked = promptsReceived(agentState)[1]!.text
  expect(asked).toContain('fenced `json` block')
  expect(asked).toContain('"verdict"')
  expect(asked).toMatch(/## Output of plan\n<pasted_content id="\w+">\nplan\n/)
})

test('a decision asks for one of its branches, and a verdict that isn’t one is sent back', async () => {
  const { agentState, write, start, settled } = await boot()
  write('loose', ['format_version = 1', 'name = "Loose"', ...route('Yes, two of them', { yes: 'yes', no: 'no' }), ...step('yes', ['route']), ...step('no', ['route'])])

  const run = await settled(await start('repo:loose'))

  expect(run.status).toBe('failed')
  expect(statuses(run)).toEqual([['route', 'failed'], ['yes', 'pending'], ['no', 'pending']])
  const [asked, reminded] = promptsReceived(agentState).map((p) => p.text)
  expect(asked).toContain('"verdict":{"type":"string","enum":["yes","no"]}')
  expect(reminded).toMatch(/^Your turn ended with a fenced `json` block that doesn't match the result schema:\n\n.*"yes"\|"no"/)
})

const looseVerdict = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }

test('an unmatched verdict fails the decision and the run, and no branch runs', async () => {
  const { agentState, write, start, settled } = await boot()
  write('unmatched', ['format_version = 1', 'name = "Unmatched"', ...route('maybe', { yes: 'yes' }, [], looseVerdict), ...step('yes', ['route'])])

  const run = await settled(await start('repo:unmatched'))

  expect(run.status).toBe('failed')
  expect(run.error).toBe("Decision 'Route' produced unmatched verdict 'maybe' and has no default branch.")
  expect(statuses(run)).toEqual([['route', 'failed'], ['yes', 'pending']])
  expect(run.steps[0]).toMatchObject({ structured: { verdict: 'maybe' } })
  expect(promptsReceived(agentState)).toHaveLength(1)
})

test('an unmatched verdict takes the default branch when there is one', async () => {
  const { write, start, settled } = await boot()
  write('fallback', [
    'format_version = 1', 'name = "Fallback"',
    ...route('maybe', { yes: 'yes', default: 'no' }, [], looseVerdict),
    ...step('yes', ['route']),
    ...step('no', ['route']),
  ])

  const run = await settled(await start('repo:fallback'))

  expect(run.status).toBe('done')
  expect(statuses(run)).toEqual([['route', 'done'], ['yes', 'skipped'], ['no', 'done']])
})

test('a reply with no verdict fails the decision', async () => {
  const { write, start, settled } = await boot()
  write('loose', [
    'format_version = 1', 'name = "Loose"',
    '[[steps]]', 'id = "route"', 'name = "Route"', 'kind = "decide"', `prompt = 'json {"answer":1}'`, `schema_json = '{"type":"object"}'`,
    '[steps.branches]', 'yes = "yes"',
    ...step('yes', ['route']),
  ])

  const run = await settled(await start('repo:loose'))

  expect(run.status).toBe('failed')
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: "Decision 'Route' returned no verdict." })
  expect(statuses(run)).toEqual([['route', 'failed'], ['yes', 'pending']])
})

test('a decision whose branch names a missing step, or one beside it, is a file that can’t be read', async () => {
  const { svc, worktree, write } = await boot()
  write('missing', ['format_version = 1', 'name = "Missing"', ...route('yes', { yes: 'nowhere' }), ...step('yes', ['route'])])
  write('beside', ['format_version = 1', 'name = "Beside"', ...step('beside', []), ...route('yes', { yes: 'beside' })])
  write('bare', ['format_version = 1', 'name = "Bare"', '[[steps]]', 'id = "route"', 'name = "Route"', 'kind = "decide"', 'prompt = "Which?"'])

  const { workflows, errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing

  expect(workflows).toEqual([])
  expect(Object.fromEntries(errors.map((error) => [error.id, error.message]))).toEqual({
    'repo:bare': "step 'Route' has no branches",
    'repo:beside': "step 'Route' branch 'yes' target 'beside' does not wait on step 'Route'",
    'repo:missing': "step 'Route' branch 'yes' has invalid target 'nowhere'",
  })
})

test('a decision records what its turn spent', async () => {
  const { write, start, settled } = await boot({ FAKE_AGENT_USAGE: JSON.stringify({ input: 500, output: 20, cost: 0.125 }) })
  write('route', ['format_version = 1', 'name = "Route"', ...route('yes', { yes: 'apply' }), ...step('apply', ['route'])])

  const run = await settled(await start('repo:route'))

  expect(run.steps[0]!.usage).toEqual({ inputTokens: 500, cacheReadTokens: 0, outputTokens: 20, costUsd: 0.125, turns: 1 })
  expect(run.usage).toEqual({ inputTokens: 1000, cacheReadTokens: 0, outputTokens: 40, costUsd: 0.25, turns: 2 })
})
