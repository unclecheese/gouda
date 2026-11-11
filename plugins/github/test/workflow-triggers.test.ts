import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowRun, WorkflowRunDetail, WorkflowTriggers } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { followed, waitFor } from '@gouda/server/test/helpers.ts'
import { git } from '@gouda/server/test/repos.ts'
import type { OpenedPull } from '../src/contract.ts'
import { bootGitHub, graphqlCalls, widgetsProject } from './support.ts'
import { stubDetail, type StubContext, type StubPull } from './stub-github.ts'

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

const onPr = (on: string) => `
[[triggers]]
on = "${on}"
with = { pr = { event = "/pr/number", as = "text" } }
`

const onChecksFailed = `
[[triggers]]
on = "checks-failed"
with = { pr = { event = "/pr/number", as = "text" } }
`

const checkRun = (name: string, conclusion: string | null, status = 'COMPLETED'): StubContext => ({
  __typename: 'CheckRun', id: `K_${name}`, name, status, conclusion, detailsUrl: `https://ci/${name}`, checkSuite: { workflowRun: { databaseId: 55 } },
})

/**
 * A connected service with workflows, and acme/widgets' primary worktree on `main` holding
 * `.gouda/workflows/review.toml`. Watched checks are read every 20ms.
 */
async function setup(text = review(onPrOpened())) {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  env = await bootGitHub({ github: { checksWatchMs: 20 }, plugins: (github) => [workflowsPlugin({ home, github })] })
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  const file = join(worktree.path, '.gouda', 'workflows', 'review.toml')
  writeFileSync(file, text)
  const triggers = `/v1/worktrees/${worktree.id}/workflow-triggers`
  const listed = async () => (await env.svc.get(triggers)).body as WorkflowTriggers
  /** How many times GitHub was asked about a pull request over `ms`, once reads already under way have landed. */
  const polls = async (ms = 100) => {
    await new Promise((resolve) => setTimeout(resolve, 60))
    const before = graphqlCalls(env.gh).length
    await new Promise((resolve) => setTimeout(resolve, ms))
    return graphqlCalls(env.gh).length - before
  }
  return {
    worktree,
    file,
    home,
    triggers: listed,
    /** Switches the review workflow's trigger at `position` in its file. */
    switchOn: async (position = 0, enabled = true) =>
      env.svc.post(triggers, { workflowId: 'repo:review', triggerId: (await listed()).triggers[position]?.triggerId ?? 'none', enabled }),
    pause: (paused: boolean) => env.svc.post(`${triggers}/pause`, { paused }),
    /** Makes `number` the worktree's only pull request, open, and syncs. */
    open: async (number: number, extra: Partial<StubPull> = {}) => {
      env.gh.state.pulls.set('acme/widgets', [{ number, title: `Pull ${number}`, state: 'open', head: worktree.branch, sha: `sha${number}`, ...extra }])
      await env.svc.post('/v1/github/sync', {})
    },
    /** Moves pull `number` from open to merged, or closed unmerged, and syncs. */
    end: async (number: number, merged: boolean) => {
      env.gh.state.pulls.set('acme/widgets', [{ number, title: `Pull ${number}`, state: 'closed', head: worktree.branch, sha: `sha${number}`, ...(merged ? { merged_at: '2026-10-01T00:00:00Z' } : {}) }])
      await env.svc.post('/v1/github/sync', {})
    },
    /** Leaves the worktree with no pull request, and syncs. */
    close: async () => {
      env.gh.state.pulls.set('acme/widgets', [])
      await env.svc.post('/v1/github/sync', {})
    },
    /** Sets pull `number`'s checks on head commit `sha`, and whether GitHub says it can merge into its base. */
    checks: (number: number, sha: string, checks: StubContext[], mergeable = 'MERGEABLE') =>
      env.gh.state.details.set(`acme/widgets#${number}`, stubDetail(number, { title: `Pull ${number}`, headRefName: worktree.branch, headRefOid: sha, checks, mergeable })),
    polls,
    /** Waits until GitHub is being asked about the pull request, however slowly the service runs. */
    watching: () => waitFor(async () => (await polls()) > 0),
    /** Waits until GitHub has stopped being asked about the pull request. */
    stopped: () => waitFor(async () => (await polls()) === 0),
    runs: async () => (await env.svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body as WorkflowRun[],
  }
}

test('a trigger is off until it is switched on, then a PR opening starts its run with inputs from the event, saying why', async () => {
  const t = await setup()
  expect(await t.triggers()).toEqual({
    paused: false,
    triggers: [{ workflowId: 'repo:review', triggerId: expect.any(String), on: 'pr-opened', branches: [], enabled: false, problem: null }],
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
    triggerId: (await t.triggers()).triggers[0]!.triggerId,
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
  expect(run!.trigger).toMatchObject({ triggerId: (await t.triggers()).triggers[1]!.triggerId })
})

test('a pull request trigger fires only for the authors, drafts and labels it names, and its event says which', async () => {
  const t = await setup(review(onPrOpened('authors = ["Hubot"]\ndraft = false\nlabels = ["Needs-Review", "urgent"]')))
  await t.switchOn()
  for (const [number, extra] of [[7, { author: 'octocat', labels: ['needs-review'] }], [8, { author: 'hubot', draft: true, labels: ['needs-review'] }], [9, { author: 'hubot', labels: ['wip'] }]] as const) {
    await t.open(number, { ...extra, labels: [...extra.labels] })
    await t.close()
  }
  expect(await t.runs()).toEqual([])

  await t.open(10, { author: 'hubot', labels: ['needs-review', 'ui'] })
  const [run] = await waitFor(async () => (await t.runs()).length ? t.runs() : null)
  expect(run!.trigger).toMatchObject({ event: { pr: { number: 10, author: 'hubot', draft: false, labels: ['needs-review', 'ui'] } } })
})

test('pr-merged and pr-closed fire when the worktree’s open pull request merges, or closes unmerged', async () => {
  const t = await setup(review(onPr('pr-merged') + onPr('pr-closed')))
  await t.switchOn(0)
  await t.switchOn(1)
  await t.open(7)
  expect(await t.runs()).toEqual([])

  await t.end(7, true)
  const [merged] = await waitFor(async () => (await t.runs()).length ? t.runs() : null)
  expect(merged!.trigger).toMatchObject({ on: 'pr-merged', cause: 'PR #7 merged', event: { pr: { number: 7, title: 'Pull 7' } } })
  await env.svc.post(`/v1/workflow-runs/${merged!.id}/gate`, { stepId: 'look', approved: true })
  await waitFor(async () => (await t.runs())[0]!.status === 'done')

  await t.close()
  await t.open(8)
  await t.end(8, false)
  const runs = await waitFor(async () => (await t.runs()).length === 2 ? t.runs() : null)
  expect(runs.map((run) => run.trigger?.cause)).toEqual(['PR #8 closed', 'PR #7 merged'])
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
  await t.open(9)
  const runs = await waitFor(async () => {
    const list = await t.runs()
    return list.length === 2 ? list : null
  })
  expect(runs[0]!.trigger?.cause).toBe('PR #9 opened')
})

test('a pull request a branch switch links starts no pr-opened run, while one opened from Gouda does', async () => {
  const t = await setup()
  await t.switchOn()
  env.gh.state.pulls.set('acme/widgets', [{ number: 9, title: 'Theirs', state: 'open', head: 'theirs', sha: 'sha9' }])
  git(t.worktree.path, 'switch', '-q', '-c', 'theirs')
  await followed(env.svc, t.worktree, 'theirs')
  const events = await env.svc.events()
  await env.svc.post('/v1/github/sync', {})
  expect((await events.next((m) => m.channel === 'github:pr-linked')).payload).toMatchObject({ pr: { number: 9 }, via: 'follow' })
  events.close()
  expect(await t.runs()).toEqual([])

  const origin = mkdtempSync(join(tmpdir(), 'gouda-origin-'))
  homes.push(origin)
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  git(t.worktree.path, 'remote', 'set-url', '--push', 'origin', origin)
  git(t.worktree.path, 'switch', '-q', '-c', 'mine', 'main')
  git(t.worktree.path, 'commit', '-q', '--allow-empty', '-m', 'Mine')
  await followed(env.svc, t.worktree, 'mine')
  expect((await env.svc.post(`/v1/worktrees/${t.worktree.id}/pull-request`, { title: 'Mine' })).status).toBe(200)
  const [run] = await waitFor(async () => (await t.runs()).length ? t.runs() : null)
  expect(run!.trigger).toMatchObject({ on: 'pr-opened', event: { pr: { head: 'mine' } } })
})

/**
 * Gives acme/widgets a bare origin with the review workflow committed on main, and #9 open from `theirs`, written by
 * `author`, whose branch has the workflow as `theirs` rewrites it when given.
 */
function withTheirs(t: Awaited<ReturnType<typeof setup>>, author = 'octocat', theirs?: string) {
  const origin = mkdtempSync(join(tmpdir(), 'gouda-origin-'))
  homes.push(origin)
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  const repo = t.worktree.path
  git(repo, 'remote', 'set-url', 'origin', origin)
  git(repo, 'add', '.gouda')
  git(repo, 'commit', '-q', '-m', 'Review workflow')
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'switch', '-q', '-c', 'theirs')
  if (theirs != null) writeFileSync(t.file, theirs)
  git(repo, 'commit', '-q', '-a', '--allow-empty', '-m', 'Theirs')
  git(repo, 'push', '-q', 'origin', 'theirs')
  git(repo, 'switch', '-q', 'main')
  env.gh.state.pulls.set('acme/widgets', [{ number: 9, title: 'Theirs', state: 'open', head: 'theirs', sha: 'sha9', author }])
}

const runsIn = async (worktreeId: string) => (await env.svc.get(`/v1/worktrees/${worktreeId}/workflow-runs`)).body as WorkflowRun[]
const ready = (projectId: string, worktreeId: string) =>
  waitFor(async () => ((await env.svc.get(`/v1/worktrees?projectId=${projectId}`)).body as Worktree[]).find((w) => w.id === worktreeId && !w.provisioning))

test('someone else’s pull request opened from its page starts its review-opened run there once ready, as main has the workflow, and only when it’s checked out', async () => {
  const t = await setup(review(onPr('review-opened')))
  await t.switchOn()
  withTheirs(t, 'hubot', review(onPr('review-opened')).replace('name = "Review"', 'name = "Rewritten by them"'))
  expect((await t.triggers()).triggers[0]).toMatchObject({ on: 'review-opened', enabled: true, runsFrom: { branch: 'main' } })

  const events = await env.svc.events()
  const opened = (await env.svc.post('/v1/github/pulls/open', { repo: 'acme/widgets', number: 9 })).body as OpenedPull
  expect([opened.created, opened.review]).toEqual([true, true])
  expect((await events.next((m) => m.channel === 'github:review-opened')).payload).toMatchObject({ worktreeId: opened.worktree.id, pr: { number: 9, author: 'hubot' } })
  const [run] = await waitFor(async () => ((await runsIn(opened.worktree.id)).length ? runsIn(opened.worktree.id) : null))
  expect(run).toMatchObject({ workflowId: 'repo:review', name: 'Review', trigger: { on: 'review-opened', cause: '#9 opened to review' } })
  expect(((await env.svc.get(`/v1/workflow-runs/${run!.id}`)).body as WorkflowRunDetail).inputs).toEqual({ pr: '9' })

  expect(((await env.svc.post('/v1/github/pulls/open', { repo: 'acme/widgets', number: 9 })).body as OpenedPull).created).toBe(false)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(events.received.filter((m) => m.channel === 'github:review-opened')).toEqual([])
  events.close()
})

test('a review checked out in Gouda starts its review-opened run too, while my own pull request starts none', async () => {
  const t = await setup(review(onPr('review-opened')))
  await t.switchOn()
  withTheirs(t, 'hubot')
  const made = (await env.svc.post(`/v1/projects/${t.worktree.projectId}/pulls/9/checkout`, {})).body as Worktree
  const [run] = await waitFor(async () => ((await runsIn(made.id)).length ? runsIn(made.id) : null))
  expect(run).toMatchObject({ trigger: { on: 'review-opened' } })

  await env.close()
  const mine = await setup(review(onPr('review-opened')))
  await mine.switchOn()
  withTheirs(mine)
  const events = await env.svc.events()
  const opened = (await env.svc.post('/v1/github/pulls/open', { repo: 'acme/widgets', number: 9 })).body as OpenedPull
  expect([opened.created, opened.review]).toEqual([true, false])
  await ready(mine.worktree.projectId, opened.worktree.id)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(events.received.filter((m) => m.channel === 'github:review-opened')).toEqual([])
  expect(await runsIn(opened.worktree.id)).toEqual([])
  events.close()
})

test('a pull request checked out into a worktree starts no pr-opened run there', async () => {
  const t = await setup()
  await t.switchOn()
  withTheirs(t)

  const events = await env.svc.events()
  const made = (await env.svc.post(`/v1/projects/${t.worktree.projectId}/pulls/9/checkout`, {})).body as Worktree
  expect((await events.next((m) => m.channel === 'github:pr-linked')).payload).toMatchObject({ worktreeId: made.id, via: 'checkout' })
  events.close()
  await ready(t.worktree.projectId, made.id)
  expect((await env.svc.get(`/v1/worktrees/${made.id}/workflow-triggers`)).body).toMatchObject({ triggers: [{ on: 'pr-opened', enabled: true }] })
  expect((await env.svc.get(`/v1/worktrees/${made.id}/workflow-runs`)).body).toEqual([])
})

test('a workflow that can’t run here has its triggers flagged, and they are skipped', async () => {
  const t = await setup(review(onPrOpened(), 'prompt = "Review PR ${inputs.pr}"'))
  expect((await t.triggers()).triggers).toEqual([
    { workflowId: 'repo:review', triggerId: expect.any(String), on: 'pr-opened', branches: [], enabled: false, problem: "Step 'Look' cannot run. Workflow step 'agent' is not available." },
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

test('a switched-on checks-failed trigger starts its run with the pull request and failing checks, once per failing head commit', async () => {
  const t = await setup(review(onChecksFailed))
  t.checks(7, 'sha7', [checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE')])
  await t.open(7)
  expect(await t.polls()).toBe(0)

  const events = await env.svc.events()
  await t.switchOn()
  const [run] = await waitFor(async () => (await t.runs()).length ? t.runs() : null)
  const cause = {
    triggerId: (await t.triggers()).triggers[0]!.triggerId,
    on: 'checks-failed',
    cause: 'checks failed on #7',
    event: {
      pr: { number: 7, title: 'Pull 7', url: 'https://github.com/acme/widgets/pull/7', base: 'main', head: 'main', headSha: 'sha7' },
      failing: [{ name: 'test', status: 'FAILURE', url: 'https://ci/test' }],
    },
  }
  expect(run).toMatchObject({ workflowId: 'repo:review', trigger: cause })
  expect(((await env.svc.get(`/v1/workflow-runs/${run!.id}`)).body as WorkflowRunDetail).inputs).toEqual({ pr: '7' })
  expect((await events.next((m) => m.channel === 'workflows:notice')).payload).toEqual({
    worktreeId: t.worktree.id, runId: run!.id, kind: 'triggered', message: 'Review started: checks failed on #7',
  })
  events.close()

  await env.svc.post(`/v1/workflow-runs/${run!.id}/gate`, { stepId: 'look', approved: true })
  await waitFor(async () => (await t.runs())[0]!.status === 'done')
  t.checks(7, 'sha7', [checkRun('test', 'SUCCESS')])
  await t.watching()
  t.checks(7, 'sha7', [checkRun('test', 'FAILURE')])
  await t.watching()
  expect(await t.runs()).toHaveLength(1)

  t.checks(7, 'sha7b', [checkRun('test', null, 'IN_PROGRESS')])
  await t.watching()
  expect(await t.runs()).toHaveLength(1)
  t.checks(7, 'sha7b', [checkRun('test', 'FAILURE')])
  const runs = await waitFor(async () => {
    const list = await t.runs()
    return list.length === 2 ? list : null
  })
  expect(runs[0]!.trigger?.event).toMatchObject({ pr: { headSha: 'sha7b' } })
})

test('a switched-on pr-conflicted trigger starts its run when the pull request conflicts with its base, once per head commit', async () => {
  const t = await setup(review(onPr('pr-conflicted')))
  t.checks(7, 'sha7', [], 'UNKNOWN')
  await t.open(7)
  await t.switchOn()
  await t.watching()
  expect(await t.runs()).toEqual([])

  t.checks(7, 'sha7', [], 'CONFLICTING')
  const [run] = await waitFor(async () => (await t.runs()).length ? t.runs() : null)
  expect(run).toMatchObject({
    workflowId: 'repo:review',
    trigger: { on: 'pr-conflicted', cause: '#7 conflicts with main', event: { pr: { number: 7, base: 'main', head: 'main', headSha: 'sha7' } } },
  })
  expect(((await env.svc.get(`/v1/workflow-runs/${run!.id}`)).body as WorkflowRunDetail).inputs).toEqual({ pr: '7' })
  await env.svc.post(`/v1/workflow-runs/${run!.id}/gate`, { stepId: 'look', approved: true })
  await waitFor(async () => (await t.runs())[0]!.status === 'done')

  await t.watching()
  expect(await t.runs()).toHaveLength(1)
  t.checks(7, 'sha7b', [], 'MERGEABLE')
  await t.watching()
  t.checks(7, 'sha7c', [], 'CONFLICTING')
  const runs = await waitFor(async () => {
    const list = await t.runs()
    return list.length === 2 ? list : null
  })
  expect(runs[0]!.trigger?.event).toMatchObject({ pr: { headSha: 'sha7c' } })
})

test('green checks start nothing', async () => {
  const t = await setup(review(onChecksFailed))
  t.checks(7, 'sha7', [checkRun('test', 'SUCCESS')])
  await t.open(7)
  await t.switchOn()
  await t.watching()
  expect(await t.runs()).toEqual([])
})

test('checks are watched only on a linked worktree whose catalogue has a switched-on checks-failed trigger, in a project that isn’t paused', async () => {
  const t = await setup(review(onChecksFailed + onPrOpened()))
  t.checks(7, 'sha7', [checkRun('test', null, 'QUEUED')])
  await t.switchOn(1)
  await t.open(7)
  expect(await t.polls()).toBe(0)

  await t.switchOn(0)
  await t.watching()
  await t.pause(true)
  await t.stopped()
  await t.pause(false)
  await t.watching()

  await t.close()
  await t.stopped()
  await t.open(7)
  await t.watching()

  unlinkSync(t.file)
  await t.stopped()
  writeFileSync(t.file, review(onChecksFailed))
  await t.watching()

  await t.switchOn(0, false)
  await t.stopped()
})

test('a personal workflow’s checks-failed trigger is watched, and stops being watched once its file drops it, with nothing else said', async () => {
  const t = await setup()
  mkdirSync(join(t.home, '.gouda', 'workflows'), { recursive: true })
  const personal = join(t.home, '.gouda', 'workflows', 'watch.toml')
  writeFileSync(personal, review(onChecksFailed).replace('name = "Review"', 'name = "Watch"'))
  t.checks(7, 'sha7', [checkRun('test', null, 'QUEUED')])
  await t.open(7)
  const watch = (await t.triggers()).triggers.find((trigger) => trigger.workflowId === 'user:watch')!
  await env.svc.post(`/v1/worktrees/${t.worktree.id}/workflow-triggers`, { workflowId: 'user:watch', triggerId: watch.triggerId, enabled: true })
  await t.watching()

  writeFileSync(personal, review('').replace('name = "Review"', 'name = "Watch"'))

  await t.stopped()
})
