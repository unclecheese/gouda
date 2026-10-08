import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowRun, WorkflowRunDetail, WorkflowTriggers } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { bootGitHub, widgetsProject } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
const homes: string[] = []
afterEach(async () => {
  await env?.close()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** A workflow whose run waits at a gate, so it stays live until the gate is answered. */
const review = (triggers: string, steps = 'kind = "gate-human"\nprompt = "Look at PR ${inputs.pr}"') => `format_version = 1
name = "Review"

[[inputs]]
name = "pr"
required = true
${triggers}
[[steps]]
id = "look"
name = "Look"
${steps}
`

const onPrOpened = (extra = '') => `
[[triggers]]
on = "pr-opened"
with = { pr = { event = "/pr/number", as = "text" } }
${extra}
`

/** A connected service with workflows, and acme/widgets' primary worktree on `main` holding `.gouda/workflows/review.toml`. */
async function setup(text = review(onPrOpened())) {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  env = await bootGitHub({ plugins: (github) => [workflowsPlugin({ home, github })] })
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'review.toml'), text)
  const triggers = `/v1/worktrees/${worktree.id}/workflow-triggers`
  return {
    worktree,
    triggers: async () => (await env.svc.get(triggers)).body as WorkflowTriggers,
    switchOn: (index = 0, enabled = true) => env.svc.post(triggers, { workflowId: 'repo:review', index, enabled }),
    pause: (paused: boolean) => env.svc.post(`${triggers}/pause`, { paused }),
    /** Makes `number` the worktree's only pull request, open, and syncs. */
    open: async (number: number) => {
      env.gh.state.pulls.set('acme/widgets', [{ number, title: `Pull ${number}`, state: 'open', head: worktree.branch, sha: `sha${number}` }])
      await env.svc.post('/v1/github/sync', {})
    },
    /** Leaves the worktree with no pull request, and syncs. */
    close: async () => {
      env.gh.state.pulls.set('acme/widgets', [])
      await env.svc.post('/v1/github/sync', {})
    },
    runs: async () => (await env.svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body as WorkflowRun[],
  }
}

test('a trigger is off until it is switched on, then a PR opening starts its run with inputs from the event, saying why', async () => {
  const t = await setup()
  expect(await t.triggers()).toEqual({
    paused: false,
    triggers: [{ workflowId: 'repo:review', index: 0, on: 'pr-opened', branches: [], enabled: false, problem: null }],
  })
  await t.open(7)
  expect(await t.runs()).toEqual([])

  await t.close()
  const events = await env.svc.events()
  expect((await t.switchOn()).body).toMatchObject({ triggers: [{ enabled: true }] })
  await events.next((m) => m.channel === 'workflows:triggers-changed')
  await t.open(8)
  const [run] = await waitFor(async () => (await t.runs()).length ? t.runs() : null)
  const cause = {
    index: 0,
    on: 'pr-opened',
    cause: 'PR #8 opened',
    event: { pr: { number: 8, title: 'Pull 8', url: 'https://github.com/acme/widgets/pull/8', base: 'main', head: 'main', headSha: 'sha8' } },
  }
  expect(run).toMatchObject({ workflowId: 'repo:review', trigger: cause })
  const detail = (await env.svc.get(`/v1/workflow-runs/${run!.id}`)).body as WorkflowRunDetail
  expect(detail).toMatchObject({ inputs: { pr: '8' }, trigger: cause })
  expect((await events.next((m) => m.channel === 'workflows:notice')).payload).toEqual({
    worktreeId: t.worktree.id, runId: run!.id, kind: 'triggered', message: 'Review started: PR #8 opened',
  })
  events.close()
})

test('pausing the project stops every trigger in it until it is let go', async () => {
  const t = await setup()
  await t.switchOn()
  expect((await t.pause(true)).body).toMatchObject({ paused: true, triggers: [{ enabled: true }] })
  await t.open(7)
  expect(await t.runs()).toEqual([])

  await t.pause(false)
  await t.close()
  await t.open(9)
  await waitFor(async () => (await t.runs()).length === 1)
})

test('a trigger fires only on a branch its patterns match', async () => {
  const t = await setup(review(onPrOpened('branches = ["release/*"]') + onPrOpened('branches = ["ma*"]')))
  expect((await t.triggers()).triggers.map((trigger) => trigger.branches)).toEqual([['release/*'], ['ma*']])
  await t.switchOn(0)
  await t.open(7)
  expect(await t.runs()).toEqual([])

  await t.switchOn(1)
  await t.close()
  await t.open(8)
  const [run] = await waitFor(async () => (await t.runs()).length ? t.runs() : null)
  expect(run!.trigger).toMatchObject({ index: 1 })
})

test('a trigger never starts a second run beside a live one, and never fires twice for the same pull request', async () => {
  const t = await setup()
  await t.switchOn()
  await t.open(7)
  const [first] = await waitFor(async () => (await t.runs()).find((run) => run.status === 'gated') ? t.runs() : null)

  await t.close()
  await t.open(8)
  expect((await t.runs()).map((run) => run.id)).toEqual([first!.id])

  await env.svc.post(`/v1/workflow-runs/${first!.id}/gate`, { stepId: 'look', approved: true })
  await waitFor(async () => (await t.runs())[0]!.status === 'done')
  await t.close()
  await t.open(7)
  expect(await t.runs()).toHaveLength(1)

  await t.close()
  await t.open(8)
  const runs = await waitFor(async () => {
    const list = await t.runs()
    return list.length === 2 ? list : null
  })
  expect(runs[0]!.trigger?.cause).toBe('PR #8 opened')
})

test('a workflow that can’t run here has its triggers flagged, and they are skipped', async () => {
  const t = await setup(review(onPrOpened(), 'prompt = "Review PR ${inputs.pr}"'))
  expect((await t.triggers()).triggers).toEqual([
    { workflowId: 'repo:review', index: 0, on: 'pr-opened', branches: [], enabled: false, problem: "Step 'Look' cannot run. Workflow step 'agent' is not available." },
  ])
  await t.switchOn()
  await t.open(7)
  expect(await t.runs()).toEqual([])
})

test('switching refuses a trigger the workflow doesn’t have, and a body that doesn’t say what to do', async () => {
  const t = await setup()
  expect((await t.switchOn(3)).status).toBe(404)
  expect((await env.svc.post(`/v1/worktrees/${t.worktree.id}/workflow-triggers`, { workflowId: 'repo:review' })).status).toBe(400)
  expect((await t.pause('yes' as never)).status).toBe(400)
})
