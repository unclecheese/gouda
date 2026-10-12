import { expect, test } from 'vitest'
import type { Worktree, WorktreeCreated } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { git } from '@gouda/server/test/repos.ts'
import type { WorkflowNotice, WorkflowRun, WorkflowRunDetail, WorkflowTriggers } from '../src/contract.ts'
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
  const listed = async (workflowId: string) => ((await svc.get(triggers)).body as WorkflowTriggers).triggers.filter((trigger) => trigger.workflowId === workflowId)
  return {
    ...booted,
    listed,
    switch: (workflowId: string, triggerId: string, enabled = true) => svc.post(triggers, { workflowId, triggerId, enabled }),
    switchOn: async () => svc.post(triggers, { workflowId: 'user:setup', triggerId: (await listed('user:setup'))[0]!.triggerId, enabled: true }),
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

  const cause = { triggerId: expect.any(String), on: 'worktree-created', cause: 'Feature created', event: { worktree: { name: 'Feature', branch: 'feature', base: 'main' } } }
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

test('a worktree made for an issue or a pull request fires a worktree-created trigger, and one a workflow or a schedule made does not', async () => {
  const t = await setup()
  const made = { issue: await t.create({ name: 'Issue' }), pull: await t.create({ name: 'Pull' }), workflow: await t.create({ name: 'Run' }), schedule: await t.create({ name: 'Slot' }) }
  await t.switchOn()
  const origins: Record<keyof typeof made, WorktreeCreated['origin']> = {
    issue: { kind: 'issue', provider: 'linear', identifier: 'ENG-42' },
    pull: { kind: 'pull', number: 7 },
    workflow: { kind: 'workflow', runId: 'r1', stepId: 's1' },
    schedule: { kind: 'schedule', workflowId: 'user:setup', triggerId: 't1', slot: 's', base: 'main', branch: 'slot' },
  }
  for (const [kind, worktree] of Object.entries(made)) {
    t.svc.service.ctx.events.publish('worktrees:created', { projectId: worktree.projectId, worktreeId: worktree.id, origin: origins[kind as keyof typeof made], base: 'main' } satisfies WorktreeCreated)
  }
  await waitFor(async () => (await t.runsIn(made.issue)).length && (await t.runsIn(made.pull)).length)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await t.runsIn(made.workflow)).toEqual([])
  expect(await t.runsIn(made.schedule)).toEqual([])
})

const pair = (...triggers: string[]) => flow('Pair', `${triggers.join('')}${scripted('look', 'say = "looked"')}`)
const byWhat = (branch: string) => `[[triggers]]\non = "worktree-created"\nbranches = ["${branch}"]\n`
const byId = (branch: string) => `[[triggers]]\nid = "second"\non = "worktree-created"\nbranches = ["${branch}"]\n`

test('a trigger keeps its switch and what it fired for when its file reorders the triggers, by its id, or without one by what it does', async () => {
  const t = await setup()
  t.write('pair', pair(byWhat('a/*'), byId('b/*')), t.home)
  const [first, second] = await t.listed('user:pair')
  expect(second!.triggerId).toBe('second')
  await t.switch('user:pair', first!.triggerId)
  const made = await t.create({ name: 'A one', branch: 'a/one' })
  const [run] = await waitFor(async () => (await t.runsIn(made)).length ? t.runsIn(made) : null)
  expect(run!.trigger).toMatchObject({ triggerId: first!.triggerId })
  await t.settled(run!.id)

  t.write('pair', pair(byId('b/*'), byWhat('a/*')), t.home)

  const state = async () => (await t.listed('user:pair')).map((trigger) => [trigger.triggerId, trigger.branches, trigger.enabled])
  expect(await state()).toEqual([['second', ['b/*'], false], [first!.triggerId, ['a/*'], true]])
  t.svc.service.ctx.events.publish('worktrees:created', { projectId: made.projectId, worktreeId: made.id, origin: null, base: 'main' } satisfies WorktreeCreated)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await t.runsIn(made)).toHaveLength(1)

  await t.switch('user:pair', 'second')
  t.write('pair', pair(byId('c/*'), byWhat('z/*')), t.home)
  const [moved, changed] = await t.listed('user:pair')
  expect([moved, changed].map((trigger) => [trigger!.branches, trigger!.enabled])).toEqual([[['c/*'], true], [['z/*'], false]])
  expect(changed!.triggerId).not.toBe(first!.triggerId)
})

test('two triggers that do the same thing need ids to tell them apart', async () => {
  const t = await setup()
  t.write('pair', pair(byWhat('a/*'), byWhat('a/*')), t.home)
  const { errors } = (await t.svc.get(`/v1/worktrees/${t.worktree.id}/workflows`)).body as { errors: { id: string; message: string }[] }
  expect(errors.find((error) => error.id === 'user:pair')?.message).toBe('trigger 2 does what trigger 1 does: give one of them an id')
})

const SKIPPED = {
  needs: flow('Needs', `[[inputs]]\nname = "pr"\nrequired = true\n[[triggers]]\non = "worktree-created"\nwith = { pr = { event = "/worktree/pr" } }\n${scripted('look', 'say = "looked"')}`),
  ask: flow('Ask', '[[triggers]]\non = "worktree-created"\n[[steps]]\nid = "ask"\nname = "Ask"\nprompt = "Look around"\n'),
}

test('a trigger whose inputs can’t be filled, or whose workflow can’t run, says it wasn’t started, once for each thing it fires for', async () => {
  const t = await setup()
  t.write('needs', SKIPPED.needs, t.home)
  t.write('ask', SKIPPED.ask, t.home)
  for (const workflowId of ['user:needs', 'user:ask']) await t.switch(workflowId, (await t.listed(workflowId))[0]!.triggerId)
  const events = await t.svc.events()
  const skipped = () => events.received.filter((m) => m.channel === 'workflows:notice').map((m) => m.payload as WorkflowNotice)

  const made = await t.create({ name: 'Feature' })

  await waitFor(async () => skipped().length === 2)
  expect(skipped().sort((a, b) => a.message.localeCompare(b.message))).toEqual([
    { worktreeId: made.id, workflowId: 'user:ask', kind: 'trigger-skipped', message: "Ask wasn't started: Step 'Ask' cannot run. Workflow step 'agent' is not available." },
    { worktreeId: made.id, workflowId: 'user:needs', kind: 'trigger-skipped', message: "Needs wasn't started: workflow 'Needs' needs a value for input 'pr'" },
  ])
  expect(await t.runsIn(made)).toEqual([])

  t.svc.service.ctx.events.publish('worktrees:created', { projectId: made.projectId, worktreeId: made.id, origin: null, base: 'main' } satisfies WorktreeCreated)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(skipped()).toHaveLength(2)
  events.close()
})
