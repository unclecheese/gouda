import { expect, test } from 'vitest'
import type { Worktree, WorktreeCreated } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { git } from '@gouda/server/test/repos.ts'
import type { WorkflowRun, WorkflowRunDetail } from '../src/contract.ts'
import { boot, flow, scripted } from './support.ts'

/** A personal workflow that sets a new worktree up, told its name, branch and base. */
const SETUP = `format_version = 1
name = "Set up"

[[inputs]]
name = "branch"
required = true

[[inputs]]
name = "base"

[[triggers]]
on = "worktree-created"
with = { branch = { event = "/worktree/branch" }, base = { event = "/worktree/base" } }

[[steps]]
id = "setup"
name = "Set up"
kind = "test:scripted"
[steps.with]
say = "set up \${inputs.branch} from \${inputs.base}"
`

async function setup() {
  const booted = await boot()
  const { svc, worktree, home, write } = booted
  write('setup', SETUP, home)
  const triggers = `/v1/worktrees/${worktree.id}/workflow-triggers`
  return {
    ...booted,
    switchOn: () => svc.post(triggers, { workflowId: 'user:setup', index: 0, enabled: true }),
    /** Makes a worktree through the route and waits until it is ready. */
    create: async (body: Record<string, unknown>) => {
      const res = await svc.post(`/v1/projects/${worktree.projectId}/worktrees`, body)
      expect(res.status).toBe(201)
      const id = (res.body as Worktree).id
      return waitFor(async () => {
        const made = ((await svc.get(`/v1/worktrees?projectId=${worktree.projectId}`)).body as Worktree[]).find((w) => w.id === id)
        return made && !made.provisioning ? made : null
      })
    },
    runsIn: async (made: Worktree) => (await svc.get(`/v1/worktrees/${made.id}/workflow-runs`)).body as WorkflowRun[],
  }
}

test('a new worktree starts a switched-on worktree-created trigger’s run in it, with inputs from the event, saying why, once', async () => {
  const t = await setup()
  const off = await t.create({ name: 'Off' })
  expect(await t.runsIn(off)).toEqual([])

  await t.switchOn()
  const events = await t.svc.events()
  const made = await t.create({ name: 'Feature', base: 'main' })
  const [run] = await waitFor(async () => (await t.runsIn(made)).length ? t.runsIn(made) : null)

  const cause = { index: 0, on: 'worktree-created', cause: 'Feature created', event: { worktree: { name: 'Feature', branch: 'feature', base: 'main' } } }
  expect(run).toMatchObject({ workflowId: 'user:setup', trigger: cause })
  const detail = await t.settled(run!.id)
  expect(detail).toMatchObject({ status: 'done', inputs: { branch: 'feature', base: 'main' }, trigger: cause })
  expect(detail.steps[0]!.result).toBe('set up feature from main')
  expect((await events.next((m) => m.channel === 'workflows:notice')).payload).toEqual({
    worktreeId: made.id, runId: run!.id, kind: 'triggered', message: 'Set up started: Feature created',
  })
  events.close()

  t.svc.service.ctx.events.publish('worktrees:created', { projectId: made.projectId, worktreeId: made.id, origin: null, base: 'main' } satisfies WorktreeCreated)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await t.runsIn(made)).toHaveLength(1)
})

test('a worktree made for a branch that already exists has no base', async () => {
  const t = await setup()
  await t.switchOn()
  git(t.worktree.path, 'branch', 'existing')
  const made = await t.create({ kind: 'branch', branch: 'existing' })
  const [run] = await waitFor(async () => (await t.runsIn(made)).length ? t.runsIn(made) : null)
  expect(run!.trigger?.event).toEqual({ worktree: { name: 'existing', branch: 'existing', base: null } })
  expect((await t.settled(run!.id)).inputs).toEqual({ branch: 'existing' })
})

test('a worktree a workflow makes never fires a worktree-created trigger', async () => {
  const t = await setup()
  await t.switchOn()
  t.write('check', flow('Check', scripted('look', 'say = "looked"')), t.home)
  t.write('ship', flow('Ship', '[[steps]]\nid = "check_it"\nname = "Check it"\nkind = "workflow"\nworkflow = "check"\nisolation = "worktree"\n'), t.home)
  const events = await t.svc.events()

  const parent = await t.settled(await t.start('user:ship'))

  expect(parent.status).toBe('done')
  const childId = parent.children[0]!.worktreeId
  await events.next((m) => m.channel === 'worktrees:created' && (m.payload as WorktreeCreated).worktreeId === childId)
  events.close()
  await new Promise((resolve) => setTimeout(resolve, 100))
  const runs = (await t.svc.get(`/v1/worktrees/${childId}/workflow-runs`)).body as WorkflowRunDetail[]
  expect(runs.map((run) => run.workflowId)).toEqual(['user:check'])
})
