import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowRunDetail } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { GitHubPlugin } from '../src/server/plugin.ts'
import { bootGitHub, widgetsProject } from './support.ts'
import { stubDetail, type StubContext, type StubPull } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
const homes: string[] = []
afterEach(async () => {
  await env?.close()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const checkRun = (name: string, conclusion: string | null, status = 'COMPLETED'): StubContext => ({
  __typename: 'CheckRun', id: `K_${name}`, name, status, conclusion, detailsUrl: `https://ci/${name}`, checkSuite: { workflowRun: { databaseId: 55 } },
})
const statusContext = (context: string, state: string): StubContext => ({ __typename: 'StatusContext', id: `S_${context}`, context, state, targetUrl: null })

const OPEN: StubPull = { number: 7, title: 'Add widgets', state: 'open', head: 'main' }

/** A connected service with workflows reading the github plugin's checks, and acme/widgets' primary worktree on `main`. */
async function setup(pulls: StubPull[] = [OPEN]) {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  let handle: GitHubPlugin | undefined
  env = await bootGitHub({
    plugins: (github) => {
      handle = github
      return [workflowsPlugin({ home, github })]
    },
  })
  env.gh.state.pulls.set('acme/widgets', pulls)
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})
  return { worktree, github: handle! }
}

const setChecks = (checks: StubContext[]) => env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefName: 'main', checks }))

const POLICY = `format_version = 1
name = "Ship it"

[[steps]]
id = "ci"
name = "CI is green"
kind = "gate-policy"
policy = "checks-green"
`

async function runPolicy(worktree: Worktree) {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'ship.toml'), POLICY)
  const started = await env.svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:ship' })
  expect(started.status).toBe(201)
  return waitFor(async () => {
    const run = (await env.svc.get(`/v1/workflow-runs/${(started.body as WorkflowRunDetail).id}`)).body as WorkflowRunDetail
    return run.status === 'running' ? null : run
  })
}

test('failingChecks is empty when every check passed, skipped or was neutral', async () => {
  const { worktree, github } = await setup()
  setChecks([checkRun('test', 'SUCCESS'), checkRun('docs', 'SKIPPED'), checkRun('size', 'NEUTRAL'), statusContext('deploy', 'SUCCESS')])
  expect(await github.failingChecks(worktree.id)).toBe('')
})

test('failingChecks lists every check that is not green, failed or still running', async () => {
  const { worktree, github } = await setup()
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE'), checkRun('e2e', null, 'IN_PROGRESS'), statusContext('deploy', 'ERROR')])
  expect(await github.failingChecks(worktree.id)).toBe('- test: FAILURE (https://ci/test)\n- e2e: IN_PROGRESS (https://ci/e2e)\n- deploy: ERROR')
})

test('checkStates keeps the checks that finished red apart from those still running', async () => {
  const { worktree, github } = await setup()
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE'), checkRun('e2e', null, 'IN_PROGRESS'), checkRun('docs', null, 'QUEUED'), statusContext('deploy', 'PENDING'), statusContext('size', 'ERROR')])
  expect(await github.checkStates(worktree.id)).toEqual({
    failed: '- test: FAILURE (https://ci/test)\n- size: ERROR',
    pending: '- e2e: IN_PROGRESS (https://ci/e2e)\n- docs: QUEUED (https://ci/docs)\n- deploy: PENDING',
  })
  setChecks([checkRun('lint', 'SUCCESS')])
  expect(await github.checkStates(worktree.id)).toEqual({ failed: '', pending: '' })
  setChecks([])
  expect(await github.checkStates(worktree.id)).toBeNull()
})

test('failingChecks reads GitHub again rather than a mirror that has gone stale', async () => {
  const { worktree, github } = await setup()
  setChecks([checkRun('test', 'FAILURE')])
  expect(await github.failingChecks(worktree.id)).toBe('- test: FAILURE (https://ci/test)')
  env.gh.state.details.get('acme/widgets#7')!.checks = [checkRun('test', 'SUCCESS')]
  expect(await github.failingChecks(worktree.id)).toBe('')
})

test('failingChecks is null for a worktree with no pull request, a pull request with no checks, or an unknown worktree', async () => {
  const { worktree, github } = await setup([])
  expect(await github.failingChecks(worktree.id)).toBeNull()
  expect(await github.failingChecks('nope')).toBeNull()
  await env.close()

  const linked = await setup()
  setChecks([])
  expect(await linked.github.failingChecks(linked.worktree.id)).toBeNull()
})

test('a checks-green step passes when the pull request is green', async () => {
  const { worktree } = await setup()
  setChecks([checkRun('test', 'SUCCESS')])
  const run = await runPolicy(worktree)
  expect(run.status).toBe('done')
  expect(run.steps.map((s) => [s.stepId, s.status, s.result])).toEqual([['ci', 'done', { pass: true }]])
})

test('a checks-green step fails the run with the failing checks', async () => {
  const { worktree } = await setup()
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE')])
  const run = await runPolicy(worktree)
  expect(run.status).toBe('failed')
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'Failing checks:\n- test: FAILURE (https://ci/test)']])
  expect(run.error).toBe("Step 'CI is green': Failing checks:\n- test: FAILURE (https://ci/test)")
})

test('a checks-green step fails when there is no pull request to check', async () => {
  const { worktree } = await setup([])
  const run = await runPolicy(worktree)
  expect(run.status).toBe('failed')
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'No PR/checks to verify.']])
})
