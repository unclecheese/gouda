import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Session, Worktree, WorktreeCreated } from '@gouda/protocol/domain.ts'
import { git } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import type { StepKindContribution } from '../src/contract.ts'
import { boot as bootService, flow, stepIs, type BootOptions } from './support.ts'

/** Answers whether the worktree its run works in has `setup.txt` yet, which the project's post-create command writes. */
function readyKind(service: () => TestService): StepKindContribution {
  return {
    describe: { label: 'Ready', description: 'Looks for setup.txt.', icon: 'check', fields: [], output: { description: 'Whether it was there.', schema: { type: 'object' } } },
    handler: async (ctx) => {
      const path = service().service.ctx.worktrees.get(ctx.worktreeId).path
      return { status: 'done', structured: { ready: existsSync(join(path, 'setup.txt')), path } }
    },
  }
}

/** Names the worktree its `with.worktree` holds, as a checkout step names the one it found. */
const placeKind: StepKindContribution = {
  describe: {
    label: 'Place',
    description: 'Names a worktree.',
    icon: 'check',
    fields: [{ id: 'worktree', label: 'Worktree', type: 'text' }],
    output: { description: 'The worktree.', schema: { type: 'object', properties: { worktreeId: { type: 'string' } } } },
  },
  handler: async (ctx) => ({ status: 'done', structured: { worktreeId: ctx.def.with?.worktree } }),
}

async function boot(options: BootOptions = {}) {
  let svc: TestService | undefined
  const booted = await bootService({
    ...options,
    plugins: (workflows) => {
      workflows.register('test:ready', readyKind(() => svc!))
      workflows.register('test:place', placeKind)
      return []
    },
  })
  svc = booted.svc
  const worktrees = async () => (await svc.get(`/v1/worktrees?projectId=${booted.worktree.projectId}`)).body as Worktree[]
  const worktree = async (id: string) => (await worktrees()).find((candidate) => candidate.id === id)!
  return { ...booted, worktrees, worktreeOf: worktree }
}

const READY = flow('Check', '[[steps]]\nid = "look"\nname = "Look"\nkind = "test:ready"\n')

const isolatedChild = (extra = '') => flow('Ship', `[[steps]]\nid = "check_it"\nname = "Check it"\nkind = "workflow"\nworkflow = "check"\nisolation = "worktree"\n${extra}`)

const sessionsOf = async (svc: TestService) => (await svc.get('/v1/sessions')).body as Session[]

test('an isolated child runs in a new worktree cut from the parent’s current branch, once it’s ready, and the worktree stays', async () => {
  const { svc, worktree, write, start, settled, read, worktreeOf } = await boot()
  git(worktree.path, 'checkout', '-q', '-b', 'feature')
  writeFileSync(join(worktree.path, 'work.txt'), 'in progress\n')
  git(worktree.path, 'add', 'work.txt')
  git(worktree.path, 'commit', '-q', '-m', 'work')
  await svc.patch(`/v1/projects/${worktree.projectId}`, { postCreateCommand: 'sleep 0.3 && echo ready > setup.txt' })
  const events = await svc.events()
  write('check', READY)
  write('ship', isolatedChild())

  const parent = await settled(await start('repo:ship'))

  expect(parent.status).toBe('done')
  const childId = parent.children[0]!.worktreeId
  expect(childId).not.toBe(worktree.id)
  const made = await worktreeOf(childId)
  expect(made).toMatchObject({
    name: 'Ship: Check it',
    branch: `feature-wf-${parent.id.slice(0, 8)}-check-it`,
    provisioning: null,
    archivedAt: null,
    origin: { kind: 'workflow', runId: parent.id, stepId: 'check_it' },
  })
  expect(git(made.path, 'log', '-1', '--format=%s')).toBe('work')
  const child = await read(parent.children[0]!.runId)
  expect(child).toMatchObject({ worktreeId: childId, status: 'done' })
  expect(child.steps[0]!.structured).toMatchObject({ ready: true })
  expect(parent.steps[0]!.structured).toMatchObject({ child: { worktreeId: childId } })
  expect(parent.worktrees).toEqual([{ id: childId, name: 'Ship: Check it', branch: made.branch }])
  const created = await events.next((m) => m.channel === 'worktrees:created')
  expect(created.payload).toEqual({ projectId: worktree.projectId, worktreeId: childId, origin: made.origin!, base: 'feature' } satisfies WorktreeCreated)
  events.close()
})

test('a worktree that fails to make fails the step with the reason, and the run with it', async () => {
  const { svc, worktree, write, start, settled, worktrees } = await boot()
  await svc.patch(`/v1/projects/${worktree.projectId}`, { postCreateCommand: 'exit 3' })
  write('check', READY)
  write('ship', isolatedChild())

  const parent = await settled(await start('repo:ship'))

  const reason = "Couldn't make a worktree for it: Post-create command exited with 3."
  expect(parent.steps[0]).toMatchObject({ status: 'failed', error: reason })
  expect(parent).toMatchObject({ status: 'failed', error: `Step 'Check it': ${reason}`, children: [], worktrees: [] })
  expect((await worktrees()).find((w) => w.origin)?.provisioning).toMatchObject({ status: 'failed' })
})

test('an isolated agent step takes its turn in its own worktree, and its output names the worktree and branch', async () => {
  const { svc, worktree, write, start, settled, worktreeOf } = await boot({ agents: true })
  write('try', flow('Try', [
    '[[steps]]\nid = "spike"\nname = "Spike"\nprompt = "echo tried it"\nisolation = "worktree"\n',
    '[[steps]]\nid = "report"\nname = "Report"\nkind = "if"\ncondition = { left = { step = "spike", pointer = "/branch" }, op = "present" }\nbranches = { true = "yes", otherwise = "no" }\n',
    '[[steps]]\nid = "yes"\nname = "Yes"\nkind = "test:ready"\n',
    '[[steps]]\nid = "no"\nname = "No"\nkind = "test:ready"\nafter = ["report"]\n',
  ].join('')))

  const run = await settled(await start('repo:try'))

  expect(run.status).toBe('done')
  const spike = run.steps[0]!
  const made = await worktreeOf(spike.worktreeId!)
  expect(made).toMatchObject({ branch: `main-wf-${run.id.slice(0, 8)}-spike`, origin: { kind: 'workflow', runId: run.id, stepId: 'spike' } })
  expect(spike).toMatchObject({ status: 'done', result: 'tried it', structured: { result: 'tried it', worktreeId: made.id, branch: made.branch } })
  expect((await sessionsOf(svc)).find((session) => session.id === spike.sessionId)).toMatchObject({ worktreeId: made.id })
  expect(run.steps.map((step) => [step.stepId, step.status])).toEqual([['spike', 'done'], ['report', 'done'], ['yes', 'done'], ['no', 'skipped']])
  expect(worktree.id).not.toBe(made.id)
})

test('retrying an isolated step keeps its worktree, and one archived meanwhile is replaced under the next free name', async () => {
  const { svc, write, start, settled, until, worktreeOf } = await boot({ agents: true })
  write('try', flow('Try', '[[steps]]\nid = "spike"\nname = "Spike"\nprompt = "fail"\nisolation = "worktree"\n'))

  const runId = await start('repo:try')
  const failed = await settled(runId)
  expect(failed.steps[0]!.status).toBe('failed')
  const first = failed.steps[0]!.worktreeId!

  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'spike', prompt: 'fail' })).status).toBe(200)
  const again = await until(runId, (run) => run.status === 'failed' && run.steps[0]!.updatedAt > failed.steps[0]!.updatedAt)
  expect(again.steps[0]!.worktreeId).toBe(first)

  expect((await svc.post(`/v1/workflow-runs/${runId}/archive-worktrees`)).status).toBe(200)
  expect((await worktreeOf(first)).archivedAt).not.toBeNull()
  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'spike', prompt: 'echo done' })).status).toBe(200)
  const done = await until(runId, stepIs('spike', 'done'))

  const second = await worktreeOf(done.steps[0]!.worktreeId!)
  expect(second.id).not.toBe(first)
  expect(second.branch).toBe(`${(await worktreeOf(first)).branch}-2`)
  const session = (await sessionsOf(svc)).find((candidate) => candidate.id === done.steps[0]!.sessionId)
  expect(session).toMatchObject({ worktreeId: second.id })
})

test('archiving a finished run’s worktrees refuses uncommitted changes until confirmed, and a live run’s not at all', async () => {
  const { svc, write, start, settled, worktreeOf } = await boot({ hangs: true })
  write('check', READY)
  write('ship', isolatedChild())
  write('wait', flow('Wait', '[[steps]]\nid = "hold"\nname = "Hold"\nkind = "test:scripted"\n[steps.with]\nhang = true\n'))

  const live = await start('repo:wait')
  expect((await svc.post(`/v1/workflow-runs/${live}/archive-worktrees`)).body).toMatchObject({ error: 'run_live' })
  await svc.post(`/v1/workflow-runs/${live}/cancel`)

  const parent = await settled(await start('repo:ship'))
  const made = await worktreeOf(parent.worktrees[0]!.id)
  writeFileSync(join(made.path, 'notes.txt'), 'keep me\n')

  const refused = await svc.post(`/v1/workflow-runs/${parent.id}/archive-worktrees`)
  expect(refused).toMatchObject({ status: 409, body: { error: 'worktree_dirty', message: 'Ship: Check it has 1 uncommitted change.' } })
  expect((await worktreeOf(made.id)).archivedAt).toBeNull()

  const archived = await svc.post(`/v1/workflow-runs/${parent.id}/archive-worktrees`, { force: true })
  expect(archived.status).toBe(200)
  expect(archived.body.worktrees).toEqual([])
  expect((await worktreeOf(made.id)).archivedAt).not.toBeNull()
  expect(existsSync(made.path)).toBe(false)
})

test('a worktree made by a run’s child counts as the run’s', async () => {
  const { write, start, settled } = await boot()
  write('check', READY)
  write('inner', isolatedChild().replace('name = "Ship"', 'name = "Inner"'))
  write('outer', flow('Outer', '[[steps]]\nid = "inner"\nname = "Inner"\nkind = "workflow"\nworkflow = "inner"\n'))

  const outer = await settled(await start('repo:outer'))

  expect(outer.status).toBe('done')
  expect(outer.worktrees.map((worktree) => worktree.name)).toEqual(['Inner: Check it'])
})

test('an isolated agent step without a schema reads as its text in a template, and as its worktree through a binding', async () => {
  const { log, write, start, settled } = await boot({ agents: true })
  write('try', flow('Try', [
    '[[steps]]\nid = "spike"\nname = "Spike"\nprompt = "echo tried it"\nisolation = "worktree"\n',
    '[[steps]]\nid = "said"\nname = "Said"\nkind = "test:scripted"\n[steps.with]\nsay = "${steps.spike.output}"\n',
    '[[steps]]\nid = "where"\nname = "Where"\nkind = "if"\nafter = ["spike"]\ncondition = { left = { step = "spike", pointer = "/worktreeId" }, op = "present" }\nbranches = { true = "yes", otherwise = "no" }\n',
    '[[steps]]\nid = "yes"\nname = "Yes"\nkind = "test:ready"\n',
    '[[steps]]\nid = "no"\nname = "No"\nkind = "test:ready"\nafter = ["where"]\n',
  ].join('')))

  const run = await settled(await start('repo:try'))

  expect(run.status).toBe('done')
  expect(run.steps.find((step) => step.stepId === 'said')!.result).toBe('tried it')
  expect(log).toContain('start said after spike=tried it')
  expect(run.steps.map((step) => [step.stepId, step.status])).toEqual([['spike', 'done'], ['said', 'done'], ['where', 'done'], ['yes', 'done'], ['no', 'skipped']])
})

test('an agent step works in the worktree an earlier step names, once it is ready, with its session there', async () => {
  const { svc, worktree, write, start, settled } = await boot({ agents: true })
  const project = { id: worktree.projectId }
  const elsewhere = (await svc.post(`/v1/projects/${project.id}/worktrees`, { name: 'elsewhere' })).body as Worktree
  write('there', flow('There', [
    `[[steps]]\nid = "place"\nname = "Place"\nkind = "test:place"\n[steps.with]\nworktree = "${elsewhere.id}"\n`,
    '[[steps]]\nid = "work"\nname = "Work"\nprompt = "echo worked"\nworktree = { step = "place", pointer = "/worktreeId" }\n',
  ].join('')))

  const run = await settled(await start('repo:there'))

  expect(run.status).toBe('done')
  const work = run.steps[1]!
  expect(work).toMatchObject({ status: 'done', worktreeId: elsewhere.id, result: 'worked' })
  expect((await sessionsOf(svc)).find((session) => session.id === work.sessionId)).toMatchObject({ worktreeId: elsewhere.id })
  expect(run.worktreeId).toBe(worktree.id)
})

test('a step naming a worktree that is not one of the project’s fails with why', async () => {
  const { write, start, settled } = await boot({ agents: true })
  write('there', flow('There', [
    '[[steps]]\nid = "place"\nname = "Place"\nkind = "test:place"\n[steps.with]\nworktree = "nope"\n',
    '[[steps]]\nid = "work"\nname = "Work"\nprompt = "echo worked"\nworktree = { step = "place", pointer = "/worktreeId" }\n',
  ].join('')))

  const run = await settled(await start('repo:there'))

  expect(run.steps[1]).toMatchObject({ status: 'failed', error: "'nope' isn't a worktree in this project." })
})

test('only agent and Run a workflow steps can name a worktree, and an agent step can’t also ask for a new one', async () => {
  const { svc, worktree, write } = await boot({ agents: true })
  const place = '[[steps]]\nid = "place"\nname = "Place"\nkind = "test:place"\n'
  write('both', flow('Both', `${place}[[steps]]\nid = "work"\nname = "Work"\nprompt = "hi"\nisolation = "worktree"\nworktree = { step = "place", pointer = "/worktreeId" }\n`))
  write('ready', flow('Ready', `${place}[[steps]]\nid = "look"\nname = "Look"\nkind = "test:ready"\nworktree = { step = "place", pointer = "/worktreeId" }\n`))
  const { errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as { errors: Array<{ file: string; message: string }> }
  expect(errors.find((e) => e.file === 'both')?.message).toContain("step 'Work' can't work both in a new worktree and in the one it names")
  expect(errors.find((e) => e.file === 'ready')?.message).toContain("is a 'test:ready' step, which can't run in a worktree it names")
})
