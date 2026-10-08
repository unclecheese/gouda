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

test('checkStates reads every check green when each passed, was skipped or was neutral', async () => {
  const { worktree, github } = await setup()
  setChecks([checkRun('test', 'SUCCESS'), checkRun('docs', 'SKIPPED'), checkRun('size', 'NEUTRAL'), statusContext('deploy', 'SUCCESS')])
  expect(await github.checkStates(worktree.id)).toEqual({ headSha: 'abc123', count: 4, failing: '', failed: '', pending: '' })
})

test('checkStates keeps the checks that finished red apart from those still running, and lists both as failing', async () => {
  const { worktree, github } = await setup()
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE'), checkRun('e2e', null, 'IN_PROGRESS'), checkRun('docs', null, 'QUEUED'), statusContext('deploy', 'PENDING'), statusContext('size', 'ERROR')])
  expect(await github.checkStates(worktree.id)).toEqual({
    headSha: 'abc123',
    count: 6,
    failing: '- test: FAILURE (https://ci/test)\n- e2e: IN_PROGRESS (https://ci/e2e)\n- docs: QUEUED (https://ci/docs)\n- deploy: PENDING\n- size: ERROR',
    failed: '- test: FAILURE (https://ci/test)\n- size: ERROR',
    pending: '- e2e: IN_PROGRESS (https://ci/e2e)\n- docs: QUEUED (https://ci/docs)\n- deploy: PENDING',
  })
})

test('checkStates reads GitHub again rather than a mirror that has gone stale', async () => {
  const { worktree, github } = await setup()
  setChecks([checkRun('test', 'FAILURE')])
  expect((await github.checkStates(worktree.id))!.failed).toBe('- test: FAILURE (https://ci/test)')
  env.gh.state.details.get('acme/widgets#7')!.checks = [checkRun('test', 'SUCCESS')]
  expect((await github.checkStates(worktree.id))!.failed).toBe('')
})

test('checkStates is null only without a pull request, and a pull request with no checks has none', async () => {
  const { worktree, github } = await setup([])
  expect(await github.checkStates(worktree.id)).toBeNull()
  expect(await github.checkStates('nope')).toBeNull()
  await env.close()

  const linked = await setup()
  setChecks([])
  expect(await linked.github.checkStates(linked.worktree.id)).toEqual({ headSha: 'abc123', count: 0, failing: '', failed: '', pending: '' })
})

test('checkStates is null when GitHub can’t find the pull request, and fails when GitHub can’t be read', async () => {
  const { worktree, github } = await setup()
  expect(await github.checkStates(worktree.id)).toBeNull()

  setChecks([checkRun('test', 'SUCCESS')])
  env.gh.state.failures.push({ path: '/graphql', status: 502 })
  await expect(github.checkStates(worktree.id)).rejects.toMatchObject({ code: 'github_unavailable' })
  env.gh.state.validToken = 'revoked'
  await expect(github.checkStates(worktree.id)).rejects.toMatchObject({ code: 'reauth' })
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
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'No pull request to check.']])
})

test('a checks-green step fails when the pull request has no checks, saying so', async () => {
  const { worktree } = await setup()
  setChecks([])
  const run = await runPolicy(worktree)
  expect(run.status).toBe('failed')
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'The pull request has no checks.']])
})
