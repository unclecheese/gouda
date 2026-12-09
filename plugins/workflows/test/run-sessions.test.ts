import { expect, test } from 'vitest'
import type { Project, Session } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { WorkflowsPluginOptions } from '../src/server/plugin.ts'
import { boot as bootService } from './support.ts'

async function boot(options: WorkflowsPluginOptions) {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  const booted = await bootService({
    agents: true,
    options,
    plugins: (workflows) => {
      workflows.register('test:hold', {
        describe: { label: 'Hold', description: 'Waits until the test lets it go.', icon: 'pause', fields: [], output: { description: 'Nothing.' } },
        handler: async () => {
          await released
          return { status: 'done' }
        },
      })
      workflows.register('test:place', {
        describe: { label: 'Place', description: 'Names a worktree.', icon: 'check', fields: [{ id: 'worktree', label: 'Worktree', type: 'text' }], output: { description: 'The worktree.', schema: { type: 'object', properties: { worktreeId: { type: 'string' } } } } },
        handler: async (ctx) => ({ status: 'done', structured: { worktreeId: ctx.def.with?.worktree } }),
      })
      return []
    },
  })
  const sessions = async (runId: string) => ((await booted.svc.get('/v1/sessions')).body as Session[]).filter((session) => session.origin?.kind === 'workflow' && session.origin.runId === runId)
  return { ...booted, release, sessions }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('a run’s sessions close once it has been over for long enough, and stay open while it runs', async () => {
  const { write, start, settled, release, sessions } = await boot({ runSessionsKeptMs: 0, runSessionSweepMs: 50 })
  write('fix', [
    'format_version = 1', 'name = "Fix conflicts"',
    '[[steps]]', 'id = "fix"', 'name = "Fix"', 'prompt = "echo fixed"',
    '[[steps]]', 'id = "hold"', 'name = "Hold"', 'kind = "test:hold"',
  ].join('\n'))
  const runId = await start('repo:fix')
  await waitFor(async () => (await sessions(runId)).length === 1)
  await sleep(300)
  expect((await sessions(runId)).map((session) => session.closedAt)).toEqual([null])

  release()
  expect((await settled(runId)).status).toBe('done')
  await waitFor(async () => (await sessions(runId)).every((session) => session.closedAt != null))
})

test('a finished run’s session in a worktree it was pointed at, such as a review’s, stays open while the one in its own worktree closes', async () => {
  const { svc, worktree, write, start, settled, release, sessions } = await boot({ runSessionsKeptMs: 0, runSessionSweepMs: 50 })
  const project = ((await svc.get('/v1/projects')).body as Project[]).find((candidate) => candidate.id === worktree.projectId)!
  const review = await createWorktree(svc, project, { name: 'review' })
  write('pick-up', [
    'format_version = 1', 'name = "Pick up a PR"',
    '[[steps]]', 'id = "place"', 'name = "Check out"', 'kind = "test:place"', `with = { worktree = "${review.id}" }`,
    '[[steps]]', 'id = "review"', 'name = "Review"', 'prompt = "echo reviewed"', 'after = ["place"]', 'worktree = { step = "place", pointer = "/worktreeId" }',
    '[[steps]]', 'id = "explain"', 'name = "Explain"', 'prompt = "echo explained"', 'after = ["review"]',
  ].join('\n'))
  release()
  const runId = await start('repo:pick-up')
  expect((await settled(runId)).status).toBe('done')

  await waitFor(async () => (await sessions(runId)).some((session) => session.closedAt != null))
  await sleep(300)
  const byWorktree = Object.fromEntries((await sessions(runId)).map((session) => [session.worktreeId, session.closedAt != null]))
  expect(byWorktree).toEqual({ [worktree.id]: true, [review.id]: false })
})

test('a run that ended a short while ago keeps its sessions open', async () => {
  const { write, start, settled, release, sessions } = await boot({ runSessionsKeptMs: 60_000, runSessionSweepMs: 50 })
  write('fix', 'format_version = 1\nname = "Fix conflicts"\n[[steps]]\nid = "fix"\nname = "Fix"\nprompt = "echo fixed"\n')
  release()
  const runId = await start('repo:fix')
  expect((await settled(runId)).status).toBe('done')

  await sleep(300)

  expect((await sessions(runId)).map((session) => session.closedAt)).toEqual([null])
})

test('a retry picks a closed step session back up', async () => {
  const { svc, write, start, settled, release, sessions } = await boot({ runSessionsKeptMs: 0, runSessionSweepMs: 50 })
  write('broken', [
    'format_version = 1', 'name = "Broken"',
    '[[steps]]', 'id = "try"', 'name = "Try"', 'prompt = "fail"',
  ].join('\n'))
  release()
  const runId = await start('repo:broken')
  expect((await settled(runId)).status).toBe('failed')
  const [closed] = await waitFor(async () => {
    const found = await sessions(runId)
    return found.length && found.every((session) => session.closedAt != null) ? found : null
  })

  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'try', prompt: 'echo fixed' })).status).toBe(200)

  expect((await settled(runId)).status).toBe('done')
  expect((await sessions(runId)).map((session) => session.id)).toEqual([closed!.id])
})
