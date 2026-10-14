import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { FAKE_AGENT, noClaude, promptsReceived, sessionStarts, sessionState } from '@gouda/plugin-agents/test/support.ts'
import type { WorkflowRunDetail } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { bootGitHub, graphqlCalls, widgetsProject } from './support.ts'
import { stubDetail, type StubContext, type StubPull } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
const temps: string[] = []
afterEach(async () => {
  await env?.close()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

const checkRun = (name: string, conclusion: string | null, status = 'COMPLETED'): StubContext => ({
  __typename: 'CheckRun', id: `K_${name}`, name, status, conclusion, detailsUrl: `https://ci/${name}`, checkSuite: { workflowRun: { databaseId: 55 } },
})
const RED = [checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE')]
const GREEN = [checkRun('lint', 'SUCCESS'), checkRun('test', 'SUCCESS')]
const RUNNING = [checkRun('lint', 'SUCCESS'), checkRun('test', null, 'IN_PROGRESS')]

const OPEN: StubPull = { number: 7, title: 'Add widgets', state: 'open', head: 'main' }

/**
 * A connected service whose workflows ask the fake agent and read the stub's checks, with acme/widgets'
 * primary worktree on `main`. A test kind, `test:halt`, fails its step once `halt` is called.
 */
async function setup(pulls: StubPull[] = [OPEN], agentEnv: Record<string, string> = {}, graceMs = 300) {
  const home = temp('gouda-home-')
  const agentState = temp('gouda-fake-agent-')
  let halt!: () => void
  const halted = new Promise<void>((resolve) => (halt = resolve))
  env = await bootGitHub({
    plugins: (github) => {
      const agents = agentsPlugin({
        launch: () => ({ file: process.execPath, args: [FAKE_AGENT], env: { FAKE_AGENT_STATE: agentState, ...agentEnv } }),
        listClaudeSessions: async () => [],
        claude: noClaude,
      })
      const workflows = workflowsPlugin({ home, github, agents, checksPollMs: 10, checksGraceMs: graceMs })
      workflows.register('test:halt', {
        describe: { label: 'Halt', description: 'Fails when told to.', icon: 'x', fields: [], output: { description: 'Nothing.' } },
        handler: async () => {
          await halted
          return { status: 'failed', error: 'halted' }
        },
      })
      return [agents, workflows]
    },
  })
  env.gh.state.pulls.set('acme/widgets', pulls)
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})
  return { worktree, agentState, halt }
}

/** The pull request's checks and head commit, as `read` and `head` say each time GitHub is asked for them. */
function checksFrom(read: () => StubContext[], head: () => string = () => 'abc123') {
  const detail = stubDetail(7, { headRefName: 'main' })
  Object.defineProperty(detail, 'checks', { get: read })
  Object.defineProperty(detail, 'headRefOid', { get: head })
  env.gh.state.details.set('acme/widgets#7', detail)
}

/** A head commit that moves on with every fix Claude is sent, the way a fix that pushes moves it. */
const pushes = (agentState: string) => () => `sha-${promptsReceived(agentState).length}`

/** The pull request's checks: red until Claude has been sent `fixes` prompts, green from then on, with each fix pushed. */
const greenAfter = (agentState: string, fixes: number) => checksFrom(() => (promptsReceived(agentState).length >= fixes ? GREEN : RED), pushes(agentState))

const checkReads = () => graphqlCalls(env.gh).filter((r) => r.body.includes('pullRequest(number')).length

async function start(worktree: Worktree, steps: string) {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'fix.toml'), `format_version = 1\nname = "Fix CI"\n${steps}`)
  const started = await env.svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:fix' })
  expect(started.status).toBe(201)
  return (started.body as WorkflowRunDetail).id
}

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'safety-rail', 'completed-with-failures'])
const settled = (runId: string) =>
  waitFor(async () => {
    const run = (await env.svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
    return TERMINAL.has(run.status) ? run : null
  })
const sessions = async () => (await env.svc.get('/v1/sessions')).body as Session[]

const CI_LOOP = '[[steps]]\nid = "fix"\nname = "Fix the checks"\nkind = "ci-loop"\nprompt = "echo pushed a fix"\n'
const FAILING = 'Failing checks:\n- test: FAILURE (https://ci/test)'

test('a ci-loop resumes the same session with the failing checks until they go green', async () => {
  const { worktree, agentState } = await setup()
  greenAfter(agentState, 2)

  const run = await settled(await start(worktree, `${CI_LOOP}max_iterations = 4\n`))

  expect(run.status).toBe('done')
  const [step] = run.steps
  expect(step).toMatchObject({ status: 'done', iteration: 2, result: { green: true, iterations: 2 }, sessionId: expect.any(String) })
  const prompts = promptsReceived(agentState)
  expect(prompts.map((p) => p.text)).toEqual([`echo pushed a fix\n\n${FAILING}`, `echo pushed a fix\n\n${FAILING}`])
  expect(new Set(prompts.map((p) => p.sessionId)).size).toBe(1)
  expect(sessionStarts(agentState).map((s) => s.mcpServers.map((m) => m.name))).toEqual([['gouda']])
  expect(await sessions()).toEqual([expect.objectContaining({
    id: step!.sessionId, title: 'Fix the checks · Fix CI', origin: { kind: 'workflow', runId: run.id, stepId: 'fix' },
  })])
})

test('each round of a ci-loop counts as a turn of the step’s spend', async () => {
  const { worktree, agentState } = await setup([OPEN], { FAKE_AGENT_USAGE: JSON.stringify({ input: 800, output: 100, cost: 0.5 }) })
  greenAfter(agentState, 2)

  const run = await settled(await start(worktree, `${CI_LOOP}max_iterations = 4\n`))

  expect(run.steps[0]!.usage).toEqual({ inputTokens: 1600, cacheReadTokens: 0, outputTokens: 200, costUsd: 1, turns: 2 })
  expect(run.usage).toEqual(run.steps[0]!.usage)
})

test('a ci-loop’s step budget counts its rounds, and stops it before a round past the limit', async () => {
  const { worktree, agentState } = await setup([OPEN], { FAKE_AGENT_USAGE: JSON.stringify({ input: 800, output: 100, cost: 0.5 }) })
  greenAfter(agentState, 3)

  const run = await settled(await start(worktree, `${CI_LOOP}max_iterations = 4\nbudget = { max_turns = 2 }\n`))

  expect(run.status).toBe('safety-rail')
  expect(run.steps[0]).toMatchObject({ status: 'safety-rail', error: 'Step budget reached: 2 of 2 turns.', iteration: 2 })
  expect(run.steps[0]!.usage.turns).toBe(2)
  expect(promptsReceived(agentState)).toHaveLength(2)
})

test('a ci-loop waits for running checks to finish, then hands Claude only those that failed', async () => {
  const { worktree, agentState } = await setup()
  let checks = RUNNING
  checksFrom(() => (promptsReceived(agentState).length ? GREEN : checks), pushes(agentState))
  const before = checkReads()
  const runId = await start(worktree, CI_LOOP)
  await waitFor(async () => checkReads() >= before + 3)
  expect(promptsReceived(agentState)).toEqual([])

  checks = [...RED, checkRun('e2e', 'SUCCESS')]

  const run = await settled(runId)
  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ status: 'done', iteration: 1, result: { green: true, iterations: 1 } })
  expect(promptsReceived(agentState).map((p) => p.text)).toEqual([`echo pushed a fix\n\n${FAILING}`])
})

test('a ci-loop whose running checks finish green is done without asking Claude', async () => {
  const { worktree, agentState } = await setup()
  let checks = RUNNING
  checksFrom(() => checks)
  const before = checkReads()
  const runId = await start(worktree, CI_LOOP)
  await waitFor(async () => checkReads() >= before + 3)

  checks = GREEN

  const run = await settled(runId)
  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ status: 'done', iteration: 0, result: { green: true, iterations: 0 } })
  expect(promptsReceived(agentState)).toEqual([])
  expect(await sessions()).toEqual([])
})

test('a ci-loop on a green pull request is done without asking Claude', async () => {
  const { worktree, agentState } = await setup()
  greenAfter(agentState, 0)

  const run = await settled(await start(worktree, CI_LOOP))

  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ status: 'done', iteration: 0, result: { green: true, iterations: 0 }, sessionId: null })
  expect(promptsReceived(agentState)).toEqual([])
  expect(await sessions()).toEqual([])
})

test('a ci-loop that runs out of iterations stops the run at a limit, after three by default', async () => {
  const { worktree, agentState } = await setup()
  greenAfter(agentState, Infinity)

  const run = await settled(await start(worktree, `${CI_LOOP}[[steps]]\nid = "after"\nname = "After"\nprompt = "echo never"\n`))

  expect(run.status).toBe('safety-rail')
  expect(run.steps.map((s) => [s.stepId, s.status, s.iteration])).toEqual([['fix', 'safety-rail', 3], ['after', 'pending', 0]])
  expect(run.steps[0]!.error).toBe('Safety rail: 3 fix iterations exhausted.')
  expect(run.error).toBe("Step 'Fix the checks': Safety rail: 3 fix iterations exhausted.")
  const prompts = promptsReceived(agentState)
  expect(prompts).toHaveLength(3)
  expect(new Set(prompts.map((p) => p.sessionId)).size).toBe(1)
  expect(await sessions()).toHaveLength(1)
})

test('a ci-loop honours a lower iteration ceiling', async () => {
  const { worktree, agentState } = await setup()
  greenAfter(agentState, Infinity)

  const run = await settled(await start(worktree, `${CI_LOOP}max_iterations = 1\n`))

  expect(run.status).toBe('safety-rail')
  expect(run.steps[0]!.error).toBe('Safety rail: 1 fix iterations exhausted.')
  expect(promptsReceived(agentState)).toHaveLength(1)
})

test('a ci-loop doesn’t hand Claude the same red checks twice, and a round nothing was pushed in says the checks are unchanged', async () => {
  const { worktree, agentState } = await setup()
  checksFrom(() => RED)

  const run = await settled(await start(worktree, `${CI_LOOP}max_iterations = 2\n`))

  expect(run.status).toBe('safety-rail')
  expect(run.steps[0]).toMatchObject({ status: 'safety-rail', iteration: 2 })
  expect(promptsReceived(agentState).map((p) => p.text)).toEqual([
    `echo pushed a fix\n\n${FAILING}`,
    `echo pushed a fix\n\nThe checks are unchanged since the last fix: nothing new reached the pull request.\n\n${FAILING}`,
  ])
})

test('a ci-loop waits for checks a pull request doesn’t have yet, and fixes them once they arrive', async () => {
  const { worktree, agentState } = await setup([OPEN], {}, 15_000)
  let checks: StubContext[] = []
  checksFrom(() => (promptsReceived(agentState).length ? GREEN : checks), pushes(agentState))
  const before = checkReads()
  const runId = await start(worktree, CI_LOOP)
  await waitFor(async () => checkReads() >= before + 3)
  expect(promptsReceived(agentState)).toEqual([])

  checks = RED

  const run = await settled(runId)
  expect(run.steps[0]).toMatchObject({ status: 'done', result: { green: true, iterations: 1 } })
  expect(promptsReceived(agentState).map((p) => p.text)).toEqual([`echo pushed a fix\n\n${FAILING}`])
})

test('a pull request that never gets checks reads green once the grace period is over', async () => {
  const { worktree, agentState } = await setup()
  checksFrom(() => [])

  const run = await settled(await start(worktree, CI_LOOP))

  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ status: 'done', result: { green: true, iterations: 0 } })
  expect(promptsReceived(agentState)).toEqual([])
})

test('a ci-loop reads its checks again after GitHub fails, and gives up once the grace is over', async () => {
  const { worktree, agentState } = await setup([OPEN], {}, 2_000)
  greenAfter(agentState, 0)
  env.gh.state.failures.push({ path: '/graphql', status: 502 }, { path: '/graphql', status: 502 })
  const run = await settled(await start(worktree, CI_LOOP))
  expect(env.gh.state.failures).toEqual([])
  expect(run.steps[0]).toMatchObject({ status: 'done', result: { green: true, iterations: 0 } })

  env.gh.state.failures.push(...Array.from({ length: 2_000 }, () => ({ path: '/graphql', status: 502 })))
  const down = await settled(await start(worktree, CI_LOOP))
  env.gh.state.failures.length = 0
  expect(down.steps.map((s) => [s.status, s.error])).toEqual([['failed', "GitHub couldn't be read: github_unavailable"]])
  expect(promptsReceived(agentState)).toEqual([])
})

test('a ci-loop fails when there is no pull request to fix', async () => {
  const { worktree, agentState } = await setup([])

  const run = await settled(await start(worktree, CI_LOOP))

  expect(run.status).toBe('failed')
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['failed', 'No pull request to fix.']])
  expect(promptsReceived(agentState)).toEqual([])
})

test('a fix turn that fails fails the step and halts the run', async () => {
  const { worktree, agentState } = await setup()
  greenAfter(agentState, Infinity)

  const run = await settled(await start(worktree, '[[steps]]\nid = "fix"\nname = "Fix the checks"\nkind = "ci-loop"\nprompt = "fail to fix"\n'))

  expect(run.status).toBe('failed')
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: 'Internal error', iteration: 1, sessionId: expect.any(String) })
  expect(promptsReceived(agentState)).toHaveLength(1)
})

test('stopping a run mid-fix cancels the turn, and the loop asks no more', async () => {
  const { worktree, agentState, halt } = await setup()
  greenAfter(agentState, Infinity)
  const runId = await start(worktree, [
    '[[steps]]', 'id = "fix"', 'name = "Fix the checks"', 'kind = "ci-loop"', 'prompt = "wait for it"', 'after = []',
    '[[steps]]', 'id = "stop"', 'name = "Stop"', 'kind = "test:halt"', 'after = []', '',
  ].join('\n'))
  const session = await waitFor(async () => (await sessions())[0])
  await waitFor(async () => promptsReceived(agentState).length === 1)
  const midway = (await env.svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
  expect(midway.steps.find((s) => s.stepId === 'fix')).toMatchObject({ status: 'running', iteration: 1 })

  halt()

  const run = await settled(runId)
  expect(run.status).toBe('failed')
  expect(run.steps.find((s) => s.stepId === 'fix')!.status).toBe('cancelled')
  await waitFor(async () => (await sessionState(env.svc, session.id)) === 'idle')
  expect(promptsReceived(agentState)).toHaveLength(1)
})
