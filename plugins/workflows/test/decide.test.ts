import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { bootWithAgents, primaryWorktree, promptsReceived } from '@gouda/plugin-agents/test/support.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { WorkflowListing, WorkflowRunDetail } from '../src/contract.ts'
import { workflowsPlugin } from '../src/server/plugin.ts'

let svc: TestService | undefined
const homes: string[] = []
afterEach(async () => {
  await svc?.close()
  svc = undefined
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  const booted = await bootWithAgents({ plugins: (agents) => [workflowsPlugin({ home, agents })] })
  svc = booted.svc
  const worktree = await primaryWorktree(booted.svc)
  const write = (file: string, lines: string[]) => {
    mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
    writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), lines.join('\n'))
  }
  const start = async (workflowId: string) => {
    const res = await booted.svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
    expect(res.status).toBe(201)
    return (res.body as WorkflowRunDetail).id
  }
  return { ...booted, worktree, write, start }
}

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'safety-rail', 'completed-with-failures'])
const settled = (runId: string) =>
  waitFor(async () => {
    const run = (await svc!.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
    return TERMINAL.has(run.status) ? run : null
  })
const statuses = (run: WorkflowRunDetail) => Object.fromEntries(run.steps.map((step) => [step.stepId, step.status]))

const step = (id: string, after: string[] | null, prompt = `echo ${id}`) =>
  ['[[steps]]', `id = "${id}"`, `name = "${id}"`, `prompt = '${prompt}'`, ...(after ? [`after = [${after.map((a) => `"${a}"`).join(', ')}]`] : [])]

const route = (verdict: string, branches: Record<string, string>, after: string[] = []) => [
  '[[steps]]', 'id = "route"', 'name = "Route"', 'kind = "decide"', `prompt = 'json {"verdict":"${verdict}"}'`,
  `after = [${after.map((a) => `"${a}"`).join(', ')}]`,
  '[steps.branches]', ...Object.entries(branches).map(([key, target]) => `${key} = "${target}"`),
]

test('a decision runs its branch and skips the other, with everything only the other led to', async () => {
  const { agentState, write, start } = await boot()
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
  expect(statuses(run)).toEqual({ route: 'done', ship: 'skipped', 'ship-only': 'skipped', fix: 'done', either: 'done' })
  expect(run.steps[0]).toMatchObject({ structured: { verdict: 'fix' }, sessionId: expect.any(String) })
  expect(promptsReceived(agentState).map((p) => p.text.split('\n')[0])).toEqual(['json {"verdict":"fix"}', 'echo fix', 'echo either'])
})

test('a decision asks for a verdict and reads the output it decides on', async () => {
  const { agentState, write, start } = await boot()
  write('plan', ['format_version = 1', 'name = "Plan"', ...step('plan', []), ...route('yes', { yes: 'apply' }, ['plan']), ...step('apply', ['route'])])

  const run = await settled(await start('repo:plan'))

  expect(run.status).toBe('done')
  const asked = promptsReceived(agentState)[1]!.text
  expect(asked).toContain('fenced `json` block')
  expect(asked).toContain('"verdict"')
  expect(asked).toMatch(/## Output of plan\n<pasted_content id="\w+">\nplan\n/)
})

test('an unmatched verdict fails the decision and the run, and no branch runs', async () => {
  const { agentState, write, start } = await boot()
  write('unmatched', ['format_version = 1', 'name = "Unmatched"', ...route('maybe', { yes: 'yes' }), ...step('yes', ['route'])])

  const run = await settled(await start('repo:unmatched'))

  expect(run.status).toBe('failed')
  expect(run.error).toBe("Decision 'Route' produced unmatched verdict 'maybe' and has no default branch.")
  expect(statuses(run)).toEqual({ route: 'failed', yes: 'pending' })
  expect(run.steps[0]).toMatchObject({ structured: { verdict: 'maybe' } })
  expect(promptsReceived(agentState)).toHaveLength(1)
})

test('an unmatched verdict takes the default branch when there is one', async () => {
  const { write, start } = await boot()
  write('fallback', [
    'format_version = 1', 'name = "Fallback"',
    ...route('maybe', { yes: 'yes', default: 'no' }),
    ...step('yes', ['route']),
    ...step('no', ['route']),
  ])

  const run = await settled(await start('repo:fallback'))

  expect(run.status).toBe('done')
  expect(statuses(run)).toEqual({ route: 'done', yes: 'skipped', no: 'done' })
})

test('a reply with no verdict fails the decision', async () => {
  const { write, start } = await boot()
  write('loose', [
    'format_version = 1', 'name = "Loose"',
    '[[steps]]', 'id = "route"', 'name = "Route"', 'kind = "decide"', `prompt = 'json {"answer":1}'`, `schema_json = '{"type":"object"}'`,
    '[steps.branches]', 'yes = "yes"',
    ...step('yes', ['route']),
  ])

  const run = await settled(await start('repo:loose'))

  expect(run.status).toBe('failed')
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: "Decision 'Route' returned no verdict." })
  expect(statuses(run).yes).toBe('pending')
})

test('a decision whose branch names a missing step, or one beside it, is a file that can’t be read', async () => {
  const { worktree, write } = await boot()
  write('missing', ['format_version = 1', 'name = "Missing"', ...route('yes', { yes: 'nowhere' }), ...step('yes', ['route'])])
  write('beside', ['format_version = 1', 'name = "Beside"', ...step('beside', []), ...route('yes', { yes: 'beside' })])
  write('bare', ['format_version = 1', 'name = "Bare"', '[[steps]]', 'id = "route"', 'name = "Route"', 'kind = "decide"', 'prompt = "Which?"'])

  const { workflows, errors } = (await svc!.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing

  expect(workflows).toEqual([])
  expect(Object.fromEntries(errors.map((error) => [error.id, error.message]))).toEqual({
    'repo:bare': "step 'Route' has no branches",
    'repo:beside': "step 'Route' branch 'yes' target 'beside' does not wait on step 'Route'",
    'repo:missing': "step 'Route' branch 'yes' has invalid target 'nowhere'",
  })
})
