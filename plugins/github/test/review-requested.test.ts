import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowRun, WorkflowRunDetail, WorkflowTriggers } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { git } from '@gouda/server/test/repos.ts'
import type { ReviewRequested } from '../src/contract.ts'
import { bootGitHub, widgetsProject } from './support.ts'
import type { StubPull } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
const folders: string[] = []
afterEach(async () => {
  await env?.close()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

const temp = (prefix: string) => {
  const folder = mkdtempSync(join(tmpdir(), prefix))
  folders.push(folder)
  return folder
}

/** A review workflow named `name`, which waits at a gate once a review request starts it. */
const review = (name: string) => `format_version = 1
name = "${name}"

[[inputs]]
name = "pr"
required = true

[[triggers]]
on = "review-requested"
with = { pr = { event = "/pr/number", as = "text" } }

[[steps]]
id = "look"
name = "Look"
kind = "gate-human"
prompt = "Look at PR \${inputs.pr}"
`

const writeWorkflow = (folder: string, file: string, text: string) => {
  mkdirSync(join(folder, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(folder, '.gouda', 'workflows', `${file}.toml`), text)
}

/**
 * A connected service with workflows, and acme/widgets with a bare origin holding `feature`, which the project's
 * checkout has never fetched. `feature` commits its own copy of the review workflow, named Theirs.
 */
async function setup() {
  env = await bootGitHub({ plugins: (github) => [workflowsPlugin({ home: temp('gouda-home-'), github })] })
  const { repo, project } = await widgetsProject(env.svc)
  const origin = temp('gouda-origin-')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  git(repo, 'remote', 'set-url', 'origin', origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'switch', '-q', '-c', 'feature')
  writeWorkflow(repo, 'review', review('Theirs'))
  git(repo, 'add', '.gouda')
  git(repo, 'commit', '-q', '-m', 'Their review')
  const sha = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'push', '-q', 'origin', 'feature')
  git(repo, 'switch', '-q', 'main')
  git(repo, 'branch', '-q', '-D', 'feature')
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/feature')
  const worktrees = async () => (await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  const primary = (await worktrees())[0]!
  const triggers = `/v1/worktrees/${primary.id}/workflow-triggers`
  const listed = async () => (await env.svc.get(triggers)).body as WorkflowTriggers
  return {
    repo,
    project,
    primary,
    /** Commits the review workflow, named Review, to main, and pushes it to origin. */
    commitReview: () => {
      writeWorkflow(repo, 'review', review('Review'))
      git(repo, 'add', '.gouda')
      git(repo, 'commit', '-q', '-m', 'Review')
      git(repo, 'push', '-q', 'origin', 'main')
    },
    worktrees,
    triggers: listed,
    switchOn: async () => env.svc.post(triggers, { workflowId: 'repo:review', triggerId: (await listed()).triggers[0]!.triggerId, enabled: true }),
    /** Lists acme/widgets' open pull requests, #7 from `feature`, with `seven` laid over it, and `others`, and syncs. */
    pulls: async (seven: Partial<StubPull> = {}, ...others: StubPull[]) => {
      env.gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Add widgets', state: 'open', head: 'feature', sha, ...seven }, ...others])
      await env.svc.post('/v1/github/sync', {})
    },
    runs: async (worktree: Worktree) => (await env.svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body as WorkflowRun[],
  }
}

test('a review request checks the pull request out and runs the default branch’s workflow there, once', async () => {
  const t = await setup()
  writeWorkflow(t.repo, 'review', review('Review'))
  expect((await t.triggers()).triggers[0]).toMatchObject({ on: 'review-requested', runsFrom: { branch: 'main', there: false } })
  t.commitReview()
  expect((await t.triggers()).triggers[0]).toMatchObject({ runsFrom: { branch: 'main', there: true } })
  await t.switchOn()
  const events = await env.svc.events()

  await t.pulls()
  await t.pulls({ reviewRequests: [{ login: 'octocat' }] }, { number: 9, title: 'For the team', state: 'open', head: 'team', reviewRequests: [{ team: 'core' }] })

  const made = await waitFor(async () => (await t.worktrees()).find((worktree) => worktree.prNumber === 7) ?? null)
  expect(made).toMatchObject({ branch: 'feature', origin: { kind: 'pull', number: 7 } })
  const [run] = await waitFor(async () => ((await t.runs(made)).length ? t.runs(made) : null))
  expect(run).toMatchObject({ workflowId: 'repo:review', name: 'Review', trigger: { on: 'review-requested', cause: 'review requested on #7' } })
  expect(((await env.svc.get(`/v1/workflow-runs/${run!.id}`)).body as WorkflowRunDetail).inputs).toEqual({ pr: '7' })
  expect(events.received.filter((m) => m.channel === 'github:review-requested').map((m) => (m.payload as ReviewRequested).pr.number)).toEqual([7])

  await env.svc.post('/v1/github/sync', {})
  expect(await t.runs(made)).toHaveLength(1)
  expect((await t.worktrees()).filter((worktree) => worktree.prNumber === 7)).toHaveLength(1)
})

test('a repo’s first read starts nothing for review requests already there, and a switched-off trigger nothing for new ones', async () => {
  const t = await setup()
  t.commitReview()
  await t.switchOn()
  const events = await env.svc.events()
  await t.pulls({ reviewRequests: [{ login: 'octocat' }] })
  await env.svc.post(`/v1/worktrees/${t.primary.id}/workflow-triggers`, { workflowId: 'repo:review', triggerId: (await t.triggers()).triggers[0]!.triggerId, enabled: false })
  await t.pulls({ reviewRequests: [{ login: 'octocat' }] }, { number: 8, title: 'New ask', state: 'open', head: 'feature', reviewRequests: [{ login: 'octocat' }] })

  expect(((await events.next((m) => m.channel === 'github:review-requested')).payload as ReviewRequested).pr.number).toBe(8)
  expect(events.received.filter((m) => m.channel === 'github:review-requested')).toEqual([])
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect((await t.worktrees()).map((worktree) => worktree.prNumber ?? null)).toEqual([null])
})

test('a review request on a pull request from a fork starts nothing, and says why', async () => {
  const t = await setup()
  t.commitReview()
  await t.switchOn()
  await t.pulls()
  const events = await env.svc.events()
  await t.pulls({}, { number: 8, title: 'From a fork', state: 'open', head: 'theirs', headRepo: 'stranger/widgets', reviewRequests: [{ login: 'octocat' }] })

  expect((await events.next((m) => m.channel === 'workflows:notice')).payload).toMatchObject({
    worktreeId: t.primary.id,
    kind: 'trigger-skipped',
    message: 'Review wasn\'t started: #8 comes from a fork, so it isn’t checked out on its own. Check it out to run it there.',
  })
  expect(await t.worktrees()).toHaveLength(1)
})

test('a checkout step checks a pull request out, or finds its worktree, and a child workflow runs there', async () => {
  const t = await setup()
  await t.pulls()
  writeWorkflow(t.primary.path, 'look', `format_version = 1
name = "Look"
[[inputs]]
name = "pr"
required = true
[[steps]]
id = "tell"
name = "Tell"
kind = "gouda:notify"
[steps.with]
title = "Looking at #\${inputs.pr}"
`)
  writeWorkflow(t.primary.path, 'dispatch', `format_version = 1
name = "Dispatch"
[[inputs]]
name = "pr"
required = true
[[steps]]
id = "checkout"
name = "Check out"
kind = "gouda:checkout-pr"
[steps.with]
pr = "\${inputs.pr}"
[[steps]]
id = "look"
name = "Look there"
kind = "workflow"
workflow = "look"
worktree = { step = "checkout", pointer = "/worktreeId" }
with = { pr = { input = "pr" } }
`)
  const dispatch = async (pr: string) => {
    const started = await env.svc.post(`/v1/worktrees/${t.primary.id}/workflow-runs`, { workflowId: 'repo:dispatch', inputs: { pr } })
    expect(started.status).toBe(201)
    return waitFor(async () => {
      const run = (await env.svc.get(`/v1/workflow-runs/${(started.body as WorkflowRunDetail).id}`)).body as WorkflowRunDetail
      return run.status === 'running' ? null : run
    })
  }

  const first = await dispatch('7')
  expect(first.status).toBe('done')
  const made = (await t.worktrees()).find((worktree) => worktree.prNumber === 7)!
  expect(first.steps[0]).toMatchObject({ result: `Checked #7 out into ${made.name}.`, structured: { worktreeId: made.id, name: made.name, branch: 'feature', created: true } })
  expect(first.children).toEqual([expect.objectContaining({ worktreeId: made.id, status: 'done' })])

  const again = await dispatch('#7')
  expect(again.steps[0]).toMatchObject({ result: `#7 is in ${made.name}.`, structured: { worktreeId: made.id, created: false } })
  expect((await t.worktrees()).filter((worktree) => worktree.prNumber === 7)).toHaveLength(1)

  const missing = await dispatch('99')
  expect(missing).toMatchObject({ status: 'failed' })
  expect(missing.steps[0]!.error).toMatch(/^Couldn't check out #99: /)
})
