import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ChecksWaitProgress, WorkflowRunDetail, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin, type WorkflowsPluginOptions } from '@gouda/plugin-workflows/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { GitHubPlugin, GitHubPluginOptions } from '../src/server/plugin.ts'
import { bootGitHub, widgetsProject, type StubGitHub } from './support.ts'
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

type SetupOptions = {
  workflows?: Omit<WorkflowsPluginOptions, 'home' | 'github'>
  github?: GitHubPluginOptions
  dataDir?: string
  stub?: StubGitHub
}

/** A connected service with workflows reading the github plugin's checks. `reads` counts the checks workflows read. */
async function boot(options: SetupOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  let handle: GitHubPlugin | undefined
  const reads = { count: 0 }
  env = await bootGitHub({
    dataDir: options.dataDir,
    stub: options.stub,
    github: options.github,
    plugins: (github) => {
      handle = github
      const counted = {
        checkStates: (worktreeId: string) => {
          reads.count += 1
          return github.checkStates(worktreeId)
        },
        watchChecks: github.watchChecks,
        onChecksPoll: github.onChecksPoll,
      }
      return [workflowsPlugin({ ...options.workflows, home, github: counted })]
    },
  })
  return { github: handle!, reads }
}

/** `boot`, with acme/widgets' primary worktree on `main`. */
async function setup(pulls: StubPull[] = [OPEN], options: SetupOptions = {}) {
  const booted = await boot(options)
  env.gh.state.pulls.set('acme/widgets', pulls)
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})
  return { worktree, ...booted }
}

const setChecks = (checks: StubContext[], headRefOid = 'abc123') =>
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefName: 'main', headRefOid, checks }))

const policy = (extra = '') => `format_version = 1
name = "Ship it"

[[steps]]
id = "ci"
name = "CI is green"
kind = "gate-policy"
policy = "checks-green"
${extra}`

async function startPolicy(worktree: Worktree, extra = '') {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'ship.toml'), policy(extra))
  const started = await env.svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:ship' })
  expect(started.status).toBe(201)
  return (started.body as WorkflowRunDetail).id
}

const readRun = async (runId: string) => (await env.svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
const finished = (runId: string) => waitFor(async () => {
  const run = await readRun(runId)
  return run.status === 'running' ? null : run
})
/** The gate's step once it has started waiting. */
const waiting = (runId: string) => waitFor(async () => (await readRun(runId)).steps.find((step) => step.waitingSince != null))
const runPolicy = async (worktree: Worktree, extra = '') => finished(await startPolicy(worktree, extra))
const ONCE = 'wait = false'

test('checkStates reads every check green when each passed, was skipped or was neutral', async () => {
  const { worktree, github } = await setup()
  setChecks([checkRun('test', 'SUCCESS'), checkRun('docs', 'SKIPPED'), checkRun('size', 'NEUTRAL'), statusContext('deploy', 'SUCCESS')])
  expect(await github.checkStates(worktree.id)).toEqual({
    headSha: 'abc123', count: 4, failing: '', failed: '', pending: '', checks: { passed: ['test', 'docs', 'size', 'deploy'], failed: [], pending: [] },
  })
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
    checks: { passed: ['lint'], failed: ['test', 'size'], pending: ['e2e', 'docs', 'deploy'] },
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
  expect(await linked.github.checkStates(linked.worktree.id)).toEqual({ headSha: 'abc123', count: 0, failing: '', failed: '', pending: '', checks: { passed: [], failed: [], pending: [] } })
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

test('with wait off, a checks-green step passes when the pull request is green, with what it saw', async () => {
  const { worktree } = await setup()
  setChecks([checkRun('test', 'SUCCESS'), statusContext('deploy', 'SUCCESS')])
  const run = await runPolicy(worktree, ONCE)
  expect(run.status).toBe('done')
  expect(run.steps.map((s) => [s.stepId, s.status, s.result])).toEqual([
    ['ci', 'done', { pass: true, headSha: 'abc123', checks: { passed: ['test', 'deploy'], failed: [], pending: [] } }],
  ])
})

test('with wait off, a checks-green step fails the run with the checks failing or still running', async () => {
  const { worktree } = await setup()
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE'), checkRun('e2e', null, 'IN_PROGRESS')])
  const run = await runPolicy(worktree, ONCE)
  expect(run.status).toBe('failed')
  const error = 'Failing checks:\n- test: FAILURE (https://ci/test)\n- e2e: IN_PROGRESS (https://ci/e2e)'
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', error]])
  expect(run.error).toBe(`Step 'CI is green': ${error}`)
})

test('with wait off, a checks-green step fails at once without a pull request, or without checks', async () => {
  const { worktree } = await setup([])
  const run = await runPolicy(worktree, ONCE)
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'No pull request is linked.']])
  await env.close()

  const linked = await setup()
  setChecks([])
  const bare = await runPolicy(linked.worktree, ONCE)
  expect(bare.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'The pull request has no checks.']])
})

test('a checks-green step waits for running checks without reading them again until the watch says they settled, then passes', async () => {
  const { worktree, reads } = await setup([OPEN], { github: { checksWatchMs: 20 }, workflows: { gatePollMs: 60_000 } })
  const events = await env.svc.events()
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', null, 'IN_PROGRESS')])
  const runId = await startPolicy(worktree)
  const step = await waiting(runId)
  expect(step.status).toBe('running')
  await sleep(200)
  expect((await readRun(runId)).status).toBe('running')
  expect(reads.count).toBe(1)
  const progress = events.received.filter((m) => m.channel === 'workflows:step-event').map((m) => (m.payload as { event: Record<string, unknown> }).event)
  expect(progress).toEqual([{ type: 'checks', headSha: 'abc123', running: 1, passed: 1, failed: 0, waitedMs: expect.any(Number) }])

  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'SUCCESS')])
  const run = await finished(runId)
  expect(run.status).toBe('done')
  expect(run.steps[0]!.result).toEqual({ pass: true, headSha: 'abc123', checks: { passed: ['lint', 'test'], failed: [], pending: [] } })
  expect(reads.count).toBe(2)
})

/** The checks progress the gate has emitted on `events` for `runId`. */
const checksProgress = (events: Awaited<ReturnType<typeof env.svc.events>>, runId: string) => events.received
  .filter((m) => m.channel === 'workflows:step-event' && (m.payload as { runId: string }).runId === runId)
  .map((m) => (m.payload as { event: ChecksWaitProgress }).event)

test('a waiting checks-green step emits how its checks stand after each read, and how long it has waited since it started, across a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gouda-gate-'))
  homes.push(dataDir)
  const options: SetupOptions = { dataDir, workflows: { gatePollMs: 20 } }
  const { worktree } = await setup([OPEN], options)
  const events = await env.svc.events()
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', null, 'IN_PROGRESS'), checkRun('e2e', null, 'QUEUED')])
  const runId = await startPolicy(worktree)
  const step = await waiting(runId)
  await waitFor(async () => checksProgress(events, runId).length >= 2 || null)
  const first = checksProgress(events, runId)
  expect(first[0]).toEqual({ type: 'checks', headSha: 'abc123', running: 2, passed: 1, failed: 0, waitedMs: expect.any(Number) })
  expect(first[1]!.waitedMs).toBeGreaterThanOrEqual(first[0]!.waitedMs)

  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE'), checkRun('e2e', null, 'IN_PROGRESS')], 'def456')
  await waitFor(async () => checksProgress(events, runId).find((event) => event.headSha === 'def456'))
  expect(checksProgress(events, runId).find((event) => event.headSha === 'def456')).toMatchObject({ running: 1, passed: 1, failed: 1 })
  const stub = env.gh
  await env.svc.close()

  const since = step.waitingSince! - 10 * 60_000
  const db = new DatabaseSync(join(dataDir, 'workflows.sqlite'))
  db.prepare('UPDATE workflow_steps SET waiting_since = ? WHERE id = ?').run(since, step.id)
  db.close()
  await boot({ ...options, stub })
  const resumed = await env.svc.events()
  await env.svc.post('/v1/github/sync', {})
  const after = await waitFor(async () => checksProgress(resumed, runId)[0])
  expect(after).toMatchObject({ headSha: 'def456', running: 1, passed: 1, failed: 1 })
  expect(after.waitedMs).toBeGreaterThanOrEqual(10 * 60_000)
  expect(after.waitedMs).toBeLessThan(Date.now() - since + 1)

  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE'), checkRun('e2e', 'SUCCESS')], 'def456')
  const run = await finished(runId)
  expect(run.steps[0]!.result).toEqual({ pass: false, headSha: 'def456', checks: { passed: ['lint', 'e2e'], failed: ['test'], pending: [] } })
})

test('a checks-green step that waited fails naming the checks that finished red', async () => {
  const { worktree } = await setup([OPEN], { workflows: { gatePollMs: 20 } })
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', null, 'IN_PROGRESS')])
  const runId = await startPolicy(worktree)
  await waiting(runId)
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE')])
  const run = await finished(runId)
  expect(run.status).toBe('failed')
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'Failing checks:\n- test: FAILURE (https://ci/test)']])
  expect(run.steps[0]!.result).toEqual({ pass: false, headSha: 'abc123', checks: { passed: ['lint'], failed: ['test'], pending: [] } })
})

test('a checks-green step gives a pull request a grace to show checks, then fails without them', async () => {
  const { worktree } = await setup([OPEN], { workflows: { gatePollMs: 20, checksGraceMs: 300 } })
  setChecks([])
  const runId = await startPolicy(worktree)
  await sleep(150)
  expect((await readRun(runId)).status).toBe('running')
  const run = await finished(runId)
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'The pull request has no checks.']])
  await env.close()

  const unlinked = await setup([], { workflows: { gatePollMs: 20, checksGraceMs: 300 } })
  const lonely = await runPolicy(unlinked.worktree)
  expect(lonely.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'No pull request is linked.']])
})

test('a checks-green step passes on a pull request linked during its grace', async () => {
  const { worktree } = await setup([], { workflows: { gatePollMs: 20, checksGraceMs: 10_000 } })
  const runId = await startPolicy(worktree)
  await waiting(runId)
  env.gh.state.pulls.set('acme/widgets', [OPEN])
  setChecks([checkRun('test', 'SUCCESS')])
  await env.svc.post('/v1/github/sync', {})
  const run = await finished(runId)
  expect(run.status).toBe('done')
  expect(run.steps[0]!.result).toMatchObject({ pass: true, headSha: 'abc123' })
})

test('a checks-green step judges a new head afresh, giving it its own grace to show checks', async () => {
  const { worktree } = await setup([OPEN], { workflows: { gatePollMs: 20, checksGraceMs: 400 } })
  setChecks([checkRun('test', 'FAILURE'), checkRun('e2e', null, 'IN_PROGRESS')])
  const runId = await startPolicy(worktree)
  await waiting(runId)
  await sleep(450)
  setChecks([], 'def456')
  await sleep(200)
  expect((await readRun(runId)).status).toBe('running')
  setChecks([checkRun('test', 'SUCCESS'), checkRun('e2e', 'SUCCESS')], 'def456')
  const run = await finished(runId)
  expect(run.status).toBe('done')
  expect(run.steps[0]!.result).toEqual({ pass: true, headSha: 'def456', checks: { passed: ['test', 'e2e'], failed: [], pending: [] } })
})

test('a checks-green step reads again after GitHub fails, and fails at once on an expired sign-in', async () => {
  const { worktree } = await setup([OPEN], { workflows: { gatePollMs: 20 } })
  setChecks([checkRun('test', 'SUCCESS')])
  env.gh.state.failures.push({ path: '/graphql', status: 502 }, { path: '/graphql', status: 502 })
  const run = await runPolicy(worktree)
  expect(env.gh.state.failures).toEqual([])
  expect(run.status).toBe('done')

  env.gh.state.validToken = 'revoked'
  const started = Date.now()
  const refused = await runPolicy(worktree)
  expect(Date.now() - started).toBeLessThan(5_000)
  expect(refused.steps.map((s) => [s.status, s.error])).toEqual([['failed', "GitHub turned down Gouda's sign-in. Reconnect GitHub."]])
})

test('a checks-green step never passes on what Gouda last read when GitHub fails while it waits', async () => {
  const { worktree, github } = await setup([OPEN], { workflows: { gatePollMs: 20 } })
  setChecks([checkRun('test', 'SUCCESS')])
  expect((await github.checkStates(worktree.id))!.failing).toBe('')
  setChecks([checkRun('test', null, 'IN_PROGRESS')], 'def456')
  env.gh.state.failures.push({ path: '/graphql', status: 502 }, { path: '/graphql', status: 502 })
  const runId = await startPolicy(worktree)
  await sleep(200)
  expect((await readRun(runId)).status).toBe('running')
  expect(env.gh.state.failures).toEqual([])

  setChecks([checkRun('test', 'SUCCESS')], 'def456')
  const run = await finished(runId)
  expect(run.steps[0]!.result).toMatchObject({ pass: true, headSha: 'def456' })
})

test('a checks-green step stops waiting at once when its run is cancelled', async () => {
  const { worktree } = await setup([OPEN], { workflows: { gatePollMs: 60_000 } })
  setChecks([checkRun('test', null, 'IN_PROGRESS')])
  const runId = await startPolicy(worktree)
  await waiting(runId)
  const started = Date.now()
  await env.svc.post(`/v1/workflow-runs/${runId}/cancel`, {})
  const run = await finished(runId)
  expect(run.status).toBe('cancelled')
  expect(Date.now() - started).toBeLessThan(2_000)
})

test('a checks-green step keeps its wait clock across a restart, at its limit fails naming the checks still running, and waits afresh when retried', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gouda-gate-'))
  homes.push(dataDir)
  const options: SetupOptions = { dataDir, workflows: { gatePollMs: 20, checksGraceMs: 10_000 } }
  const { worktree } = await setup([OPEN], options)
  setChecks([checkRun('lint', 'SUCCESS'), checkRun('test', null, 'IN_PROGRESS'), statusContext('deploy', 'PENDING')])
  const runId = await startPolicy(worktree, 'wait_minutes = 30')
  const step: WorkflowStep = await waiting(runId)
  expect(step.waitingSince).toBeLessThanOrEqual(Date.now())
  const stub = env.gh
  await env.svc.close()

  const since = Date.now() - 31 * 60_000
  const db = new DatabaseSync(join(dataDir, 'workflows.sqlite'))
  db.prepare('UPDATE workflow_steps SET waiting_since = ? WHERE id = ?').run(since, step.id)
  db.close()
  await boot({ ...options, stub })
  await env.svc.post('/v1/github/sync', {})
  const run = await finished(runId)
  expect(run.status).toBe('failed')
  expect(run.steps.map((s) => [s.status, s.error, s.waitingSince])).toEqual([
    ['failed', "Checks didn't finish within 30 minutes. Still running:\n- test: IN_PROGRESS (https://ci/test)\n- deploy: PENDING", since],
  ])

  expect((await env.svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'ci' })).status).toBe(200)
  expect((await waiting(runId)).waitingSince).toBeGreaterThan(since + 30 * 60_000)
})
