import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { ForEachOutput, StepKindContribution, WorkflowListing, WorkflowRunNotice } from '../src/contract.ts'
import { boot as bootService, flow, runIs, statuses, stepIs, tempFolder, type BootOptions } from './support.ts'

/** Keys whose work fails, keys whose work waits to be let go, and how many pieces of work run at once, at most. */
const broken = new Set<string>()
const held = new Map<string, () => void>()
const work: string[] = []
let live = 0
let peak = 0
beforeEach(() => {
  broken.clear()
  held.clear()
  work.length = 0
  live = 0
  peak = 0
})

/** Works on `key` for `delayMs`, or until a held key is let go, failing when the key is broken, and answers what it did. */
const workKind: StepKindContribution = {
  describe: { label: 'Work', description: 'Works on a key.', icon: 'check', fields: [], output: { description: 'What it did.', schema: { type: 'object' } } },
  handler: async (ctx) => {
    const { key, delayMs } = ctx.def.with as { key: string; delayMs?: number }
    work.push(key)
    live++
    peak = Math.max(peak, live)
    if (held.has(key)) await new Promise<void>((resolve) => held.set(key, resolve))
    await new Promise((resolve) => setTimeout(resolve, delayMs ?? 0))
    live--
    if (broken.has(key)) return { status: 'failed', error: `${key} is broken` }
    return { status: 'done', structured: { key, worktreeId: ctx.worktreeId } }
  },
}

/** Answers its `with` table as its structured output. */
const valueKind: StepKindContribution = {
  describe: { label: 'Value', description: 'Answers its with table.', icon: 'check', fields: [], output: { description: 'Its with table.', schema: { type: 'object' } } },
  handler: async (ctx) => ({ status: 'done', structured: ctx.def.with ?? {} }),
}

const boot = (options: BootOptions = {}) => bootService({
  ...options,
  plugins: (workflows) => {
    workflows.register('test:work', workKind)
    workflows.register('test:value', valueKind)
    return []
  },
})

const FIX = `format_version = 1
name = "Fix"
[[inputs]]
name = "key"
required = true
[[inputs]]
name = "delay"
schema_json = '{"type":"number"}'
default_json = '0'
[[steps]]
id = "work"
name = "Work"
kind = "test:work"
with = { key = "\${inputs.key}" }
[[outputs]]
name = "key"
schema_json = '{"type":"string"}'
from = { step = "work", pointer = "/key" }
`

const TESTS = '[{ id = "a", label = "Alpha" }, { id = "b", label = "Beta" }, { id = "c", label = "Gamma" }]'

const plan = (tests = TESTS) => `
[[steps]]
id = "plan"
name = "Plan"
kind = "test:value"
with = { tests = ${tests} }
`

const each = (extra = 'isolation = "shared"', table = '{ key = { item = "/id" } }') => `
[[steps]]
id = "each"
name = "Fix each"
kind = "for-each"
workflow = "fix"
items = { step = "plan", pointer = "/tests" }
item_key = "/id"
with = ${table}
${extra}
`

const REPORT = `
[[steps]]
id = "report"
name = "Report"
kind = "test:value"
with = { done = "\${steps.each.output}" }
`

const sweep = (steps: string, header = '') => `format_version = 1\nname = "Sweep"\n${header}${steps}`

const outputOf = (run: { steps: { stepId: string; structured: unknown }[] }) => run.steps.find((s) => s.stepId === 'each')!.structured as ForEachOutput

test('a For-each runs its workflow once per item, titled and keyed by the item, and its output lists every child', async () => {
  const { worktree, write, start, settled, read } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan()}${each('isolation = "shared"\ntitle = "Fix ${label}"\ntitle_with = { label = { item = "/label" } }')}${REPORT}`))

  const run = await settled(await start('repo:sweep'))

  expect(run.status).toBe('done')
  expect(statuses(run)).toEqual([['plan', 'done'], ['each', 'done'], ['report', 'done']])
  expect([...work].sort()).toEqual(['a', 'b', 'c'])
  expect(run.children.map((c) => [c.stepId, c.key, c.name, c.status, c.worktreeId])).toEqual([
    ['each', 'a', 'Fix Alpha', 'done', worktree.id],
    ['each', 'b', 'Fix Beta', 'done', worktree.id],
    ['each', 'c', 'Fix Gamma', 'done', worktree.id],
  ])
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }
  const output = outputOf(run)
  expect(output).toEqual({
    children: run.children.map((c) => ({ key: c.key, title: c.name, runId: c.runId, worktreeId: worktree.id, status: 'done', outputs: { key: c.key }, usage })),
    total: 3,
    done: 3,
    failed: 0,
  })
  const child = await read(run.children[0]!.runId)
  expect(child).toMatchObject({ name: 'Fix Alpha', workflowId: 'repo:fix', inputs: { key: 'a', delay: 0 }, parent: { runId: run.id, stepId: 'each', stepName: 'Fix each' } })
  expect(run.steps[2]!.structured).toEqual({ done: JSON.stringify(output) })
})

test('titles default to the workflow’s name and the key', async () => {
  const { write, start, settled } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan()}${each()}`))

  const run = await settled(await start('repo:sweep'))

  expect(run.children.map((c) => c.name)).toEqual(['Fix: a', 'Fix: b', 'Fix: c'])
})

test('an empty list is done with nothing run, and the steps after it carry on', async () => {
  const { write, start, settled } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan('[]')}${each()}${REPORT}`))

  const run = await settled(await start('repo:sweep'))

  expect(run.status).toBe('done')
  expect(statuses(run)).toEqual([['plan', 'done'], ['each', 'done'], ['report', 'done']])
  expect(outputOf(run)).toEqual({ children: [], total: 0, done: 0, failed: 0 })
  expect(run.children).toEqual([])
  expect(work).toEqual([])
})

test('a list with a repeated or missing key, or an item the child can’t take, fails the step before any child starts', async () => {
  const { write, start, settled } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan('[{ id = "a" }, { id = "a" }, { name = "x" }, { id = "d", delay = "soon" }]')}${each('isolation = "shared"', '{ key = { item = "/id" }, delay = { item = "/delay" } }')}`))

  const run = await settled(await start('repo:sweep'))

  expect(run.status).toBe('failed')
  expect(run.steps[1]).toMatchObject({
    status: 'failed',
    error: "The list can't be run: item 2 has the same key as item 1: 'a'; item 3 has no key: '/id' isn't a string or number with something in it; item 'd': input 'delay' must be a number.",
  })
  expect(run.children).toEqual([])
  expect(work).toEqual([])
})

test('each child works in a worktree of its own by default, branched from the run’s and named for its key', async () => {
  const { svc, worktree, write, start, settled } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan('[{ id = "a" }, { id = "B 2" }]')}${each('')}`))

  const run = await settled(await start('repo:sweep'))

  expect(run.status).toBe('done')
  const worktrees = (await svc.get(`/v1/worktrees?projectId=${worktree.projectId}`)).body as Worktree[]
  const made = run.children.map((c) => worktrees.find((w) => w.id === c.worktreeId)!)
  const stem = `main-wf-${run.id.slice(0, 8)}-each`
  expect(made.map((w) => [w.branch, w.name, w.origin])).toEqual([
    [`${stem}-a`, 'Sweep: Fix each · a', { kind: 'workflow', runId: run.id, stepId: 'each', key: 'a' }],
    [`${stem}-b-2`, 'Sweep: Fix each · B 2', { kind: 'workflow', runId: run.id, stepId: 'each', key: 'B 2' }],
  ])
  expect(outputOf(run).children.map((c) => c.worktreeId)).toEqual(made.map((w) => w.id))
  expect(run.worktrees.map((w) => w.id).sort()).toEqual(made.map((w) => w.id).sort())
})

test('children run in parallel, but never more at once than the root allows', async () => {
  const many = '[{ id = "a" }, { id = "b" }, { id = "c" }, { id = "d" }]'
  const { write, start, settled } = await boot()
  write('fix', FIX.replace('with = { key = "${inputs.key}" }', 'with = { key = "${inputs.key}", delayMs = 40 }'))
  write('sweep', sweep(`${plan(many)}${each()}`))
  write('narrow', sweep(`${plan(many)}${each()}`, 'max_concurrency = 1\n'))

  expect((await settled(await start('repo:sweep'))).status).toBe('done')
  expect(peak).toBeGreaterThan(1)

  peak = 0
  expect((await settled(await start('repo:narrow'))).status).toBe('done')
  expect(peak).toBe(1)
  expect(work).toHaveLength(8)
})

test('a child that doesn’t finish done makes the step finish with failures, the run carries on, and ends finished with failures', async () => {
  const { svc, write, start, settled } = await boot()
  const events = await svc.events()
  write('fix', FIX)
  write('sweep', sweep(`${plan()}${each()}${REPORT}`))
  broken.add('b')

  const run = await settled(await start('repo:sweep'))

  expect(run.status).toBe('completed-with-failures')
  expect(run.error).toBe("Step 'Fix each': 1 of 3 child runs didn’t finish.")
  expect(statuses(run)).toEqual([['plan', 'done'], ['each', 'completed-with-failures'], ['report', 'done']])
  expect(run.steps[1]!.error).toBe('1 of 3 child runs didn’t finish.')
  const output = outputOf(run)
  expect(output).toMatchObject({ total: 3, done: 2, failed: 1 })
  expect(output.children.map((c) => [c.key, c.status, c.error ?? null])).toEqual([
    ['a', 'done', null],
    ['b', 'failed', "Step 'Work': b is broken"],
    ['c', 'done', null],
  ])
  const notice = await events.next((m) => m.channel === 'workflows:notice' && (m.payload as WorkflowRunNotice).runId === run.id)
  expect(notice.payload).toMatchObject({ kind: 'run-failed', message: 'Sweep finished with failures' })
  events.close()
})

test('retrying a For-each reruns only the children that didn’t finish done, and what came after it', async () => {
  const { svc, write, start, settled, until } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan()}${each()}${REPORT}`))
  broken.add('b')
  broken.add('c')
  const runId = await start('repo:sweep')
  const first = await settled(runId)
  expect(first.status).toBe('completed-with-failures')
  broken.clear()
  work.length = 0

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'each' })).toEqual({ status: 200, body: { ok: true } })

  const run = await until(runId, runIs('done'))
  expect([...work].sort()).toEqual(['b', 'c'])
  expect(statuses(run)).toEqual([['plan', 'done'], ['each', 'done'], ['report', 'done']])
  expect(run.children.map((c) => c.runId)).toEqual(first.children.map((c) => c.runId))
  expect(outputOf(run)).toMatchObject({ total: 3, done: 3, failed: 0 })
  expect(run.steps[2]!.structured).toEqual({ done: JSON.stringify(outputOf(run)) })
  expect((await svc.get(`/v1/worktrees/${run.worktreeId}/workflow-runs`)).body).toHaveLength(4)
})

test('retrying inside one child reopens the For-each, which settles again without rerunning that child’s siblings', async () => {
  const { svc, write, start, settled, until, read } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan()}${each()}`))
  broken.add('a')
  broken.add('b')
  const runId = await start('repo:sweep')
  const first = await settled(runId)
  const [a, b] = first.children
  broken.delete('a')
  work.length = 0

  expect(await svc.post(`/v1/workflow-runs/${a!.runId}/retry`, { stepId: 'work' })).toEqual({ status: 200, body: { ok: true } })

  const run = await until(runId, (current) => current.status === 'completed-with-failures' && current.updatedAt > first.updatedAt)
  expect(work).toEqual(['a'])
  expect(run.children.map((c) => [c.key, c.status])).toEqual([['a', 'done'], ['b', 'failed'], ['c', 'done']])
  expect(outputOf(run)).toMatchObject({ done: 2, failed: 1 })
  expect((await read(b!.runId)).status).toBe('failed')

  broken.clear()
  expect(await svc.post(`/v1/workflow-runs/${b!.runId}/retry`, { stepId: 'work' })).toEqual({ status: 200, body: { ok: true } })
  expect(statuses(await until(runId, runIs('done')))).toEqual([['plan', 'done'], ['each', 'done']])
  expect(work).toEqual(['a', 'b'])
})

test('a list that would take the tree past max_children stops at a limit before any child starts', async () => {
  const { write, start, settled } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan()}${each()}`, 'max_children = 2\n'))

  const run = await settled(await start('repo:sweep'))

  expect(run).toMatchObject({ status: 'safety-rail', error: "Step 'Fix each': Child run limit reached: 3 child runs would take the tree past 2." })
  expect(run.children).toEqual([])
  expect(work).toEqual([])
})

test('a restart picks a For-each back up with the roster it froze, starting only the children it hadn’t', async () => {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  first.write('fix', FIX.replace('[[steps]]', '[[steps]]\nid = "ok"\nname = "Approve"\nkind = "gate-human"\n[[steps]]'))
  first.write('sweep', sweep(`${plan()}${each()}`))
  const runId = await first.start('repo:sweep')
  const gated = await first.until(runId, (run) => run.status === 'gated' && run.children.length === 3)
  const [, , c] = gated.children
  await first.svc.close()
  // Between reserving the last child and starting it, with the list changed since the roster froze.
  const db = new DatabaseSync(join(dataDir, 'workflows.sqlite'))
  db.prepare('DELETE FROM workflow_steps WHERE run_id = ?').run(c!.runId)
  db.prepare('DELETE FROM workflow_runs WHERE id = ?').run(c!.runId)
  db.prepare("UPDATE workflow_dispatches SET state = 'worktree-ready' WHERE child_run_id = ?").run(c!.runId)
  db.prepare("UPDATE workflow_steps SET structured_json = '{\"tests\":[]}' WHERE run_id = ? AND step_id = 'plan'").run(runId)
  db.close()

  const second = await boot({ dataDir, home: first.home })
  const restarted = await second.until(runId, (run) => run.children.length === 3 && run.children.every((child) => child.status === 'gated'))
  expect(restarted.children.map((child) => child.runId)).toEqual(gated.children.map((child) => child.runId))
  for (const child of restarted.children) await second.svc.post(`/v1/workflow-runs/${child.runId}/gate`, { stepId: 'ok', approved: true })

  const run = await second.until(runId, runIs('done'))
  expect(outputOf(run).children.map((child) => child.key)).toEqual(['a', 'b', 'c'])
  expect((await second.svc.get(`/v1/worktrees/${first.worktree.id}/workflow-runs`)).body).toHaveLength(4)
})

test('a For-each with no list, no key, a title it can’t fill or an input from an item it can’t read makes the workflow “Can’t read”', async () => {
  const { svc, worktree, write } = await boot()
  write('fix', FIX)
  write('nolist', sweep(`${plan()}${each('isolation = "shared"').replace('items = { step = "plan", pointer = "/tests" }\nitem_key = "/id"\n', '')}`))
  write('badkey', sweep(`${plan()}${each('isolation = "shared"').replace('item_key = "/id"', 'item_key = "id"')}`))
  write('title', sweep(`${plan()}${each('title = "Fix ${label} ${inputs.x}"\ntitle_with = { name = { input = "nope" } }')}`))
  write('source', sweep(`[[steps]]\nid = "plain"\nname = "Plain"\nkind = "test:scripted"\nwith = { say = "a" }\n${each().replace('step = "plan"', 'step = "plain"').replace('/tests', '')}`))
  write('item', sweep(`${plan()}[[steps]]\nid = "one"\nname = "One"\nkind = "workflow"\nworkflow = "fix"\nwith = { key = { item = "/id" } }\n`))

  const { errors } = (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing

  expect(Object.fromEntries(errors.map((e) => [e.id, e.message.split('\n')]))).toEqual({
    'repo:nolist': [
      `step 'Fix each' needs items, such as { step = "plan", pointer = "/tests" }`,
      `step 'Fix each' needs an item key, such as "/id"`,
    ],
    'repo:badkey': ["step 'Fix each' item key 'id' is not a valid JSON pointer"],
    'repo:title': [
      "step 'Fix each' title 'name' references undeclared input 'nope'",
      "step 'Fix each' title reads 'label', which title_with doesn't bind",
      "step 'Fix each' title has invalid token '${inputs.x}'",
    ],
    'repo:source': ["step 'Fix each' items references 'plain', which has no structured output"],
    'repo:item': ["step 'One' input 'key' can't read an item here"],
  })
})

test('a child stopped at a limit or cancelled counts as one that didn’t finish', async () => {
  const { svc, write, start, until, settled } = await boot({ hangs: true })
  write('fix', flow('Fix', '[[inputs]]\nname = "key"\n[[steps]]\nid = "work"\nname = "Work"\nkind = "test:scripted"\n[steps.with]\nhang = true\n'))
  write('sweep', sweep(`${plan('[{ id = "a" }, { id = "b" }]')}${each()}`))
  const runId = await start('repo:sweep')
  const waiting = await until(runId, (run) => run.children.length === 2 && run.children.every((child) => child.status === 'running'))
  await waitFor(async () => (await until(waiting.children[1]!.runId, stepIs('work', 'running'))) && true)

  await svc.post(`/v1/workflow-runs/${waiting.children[0]!.runId}/cancel`)
  await svc.post(`/v1/workflow-runs/${waiting.children[1]!.runId}/kill`, { stepId: 'work' })

  const run = await settled(runId)
  expect(run.status).toBe('completed-with-failures')
  expect(outputOf(run).children.map((child) => child.status)).toEqual(['cancelled', 'failed'])
})

/** Archives and forgets a worktree, the way a person deletes one. */
async function deleteWorktree(svc: Awaited<ReturnType<typeof boot>>['svc'], worktreeId: string) {
  expect((await svc.post(`/v1/worktrees/${worktreeId}/archive`, { force: true })).status).toBe(200)
  expect((await svc.del(`/v1/worktrees/${worktreeId}`)).status).toBe(204)
}

test('a child whose worktree is deleted counts as failed, without holding up the step or a place under max_children', async () => {
  const { svc, write, start, settled, until } = await boot()
  write('fix', FIX)
  write('sweep', sweep(`${plan('[{ id = "a" }, { id = "b" }]')}${each('')}`, 'max_children = 2\n'))
  held.set('a', () => {})
  broken.add('b')
  const runId = await start('repo:sweep')
  const waiting = await until(runId, (run) => run.children.length === 2 && run.children[1]!.status === 'failed')
  const [a, b] = waiting.children
  await until(a!.runId, stepIs('work', 'running'))

  await deleteWorktree(svc, b!.worktreeId)
  held.get('a')!()

  const run = await settled(runId)
  expect(run.status).toBe('completed-with-failures')
  expect(outputOf(run).children.map((c) => [c.key, c.status, c.error ?? null])).toEqual([
    ['a', 'done', null],
    ['b', 'failed', 'The child run’s worktree was deleted.'],
  ])
  expect(run.children.map((c) => c.runId)).toEqual([a!.runId])

  broken.clear()
  work.length = 0
  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'each' })).toEqual({ status: 200, body: { ok: true } })

  const done = await until(runId, runIs('done'))
  expect(work).toEqual(['b'])
  expect(done.children.map((c) => [c.key, c.status])).toEqual([['a', 'done'], ['b', 'done']])
  expect(done.children[1]!.worktreeId).not.toBe(b!.worktreeId)
})

test('a child whose worktree can’t be made fails alone, the step finishes with failures, and a retry makes it again', async () => {
  const { svc, worktree, write, start, settled, until } = await boot()
  await svc.patch(`/v1/projects/${worktree.projectId}`, { postCreateCommand: 'case "$PWD" in *-b) exit 3;; esac' })
  write('fix', FIX)
  write('sweep', sweep(`${plan('[{ id = "a" }, { id = "b" }]')}${each('')}${REPORT}`))
  const runId = await start('repo:sweep')

  const run = await settled(runId)

  expect(run.status).toBe('completed-with-failures')
  expect(statuses(run)).toEqual([['plan', 'done'], ['each', 'completed-with-failures'], ['report', 'done']])
  expect(outputOf(run).children.map((c) => [c.key, c.status, c.error ?? null])).toEqual([
    ['a', 'done', null],
    ['b', 'failed', "Couldn't make a worktree for it: Post-create command exited with 3."],
  ])
  expect(work).toEqual(['a'])

  work.length = 0
  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'each' })).toEqual({ status: 200, body: { ok: true } })

  const done = await until(runId, runIs('done'))
  expect(work).toEqual(['b'])
  expect(outputOf(done)).toMatchObject({ total: 2, done: 2, failed: 0 })
})

const NOTE = `format_version = 1
name = "Note"
[[inputs]]
name = "key"
required = true
[[inputs]]
name = "status"
required = true
[[steps]]
id = "note"
name = "Note"
kind = "test:value"
with = { status = "\${inputs.status}" }
[[outputs]]
name = "status"
schema_json = '{"type":"string"}'
from = { step = "note", pointer = "/status" }
`

const NOTES = `
[[steps]]
id = "notes"
name = "Note each"
kind = "for-each"
workflow = "note"
items = { step = "each", pointer = "/children" }
item_key = "/key"
isolation = "shared"
with = { key = { item = "/key" }, status = { item = "/status" } }

[[steps]]
id = "tally"
name = "Tally"
kind = "workflow"
workflow = "note"
after = ["each"]
with = { key = { literal = "all" }, status = { step = "each", pointer = "/done", as = "text" } }
`

test('retrying a step that finished with failures runs the steps after it from scratch, on what it puts out next', async () => {
  const { svc, write, start, settled, until } = await boot()
  write('fix', FIX)
  write('note', NOTE)
  write('sweep', sweep(`${plan('[{ id = "a" }, { id = "b" }]')}${each()}${NOTES}`))
  broken.add('b')
  const runId = await start('repo:sweep')
  const first = await settled(runId)
  expect(first.status).toBe('completed-with-failures')
  const notesOf = (run: typeof first) => (run.steps.find((s) => s.stepId === 'notes')!.structured as ForEachOutput).children.map((c) => [c.key, c.outputs.status])
  expect(notesOf(first)).toEqual([['a', 'done'], ['b', 'failed']])
  broken.clear()

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'each' })).toEqual({ status: 200, body: { ok: true } })

  const run = await until(runId, runIs('done'))
  expect(notesOf(run)).toEqual([['a', 'done'], ['b', 'done']])
  expect(run.steps.find((s) => s.stepId === 'tally')!.structured).toMatchObject({ outputs: { status: '2' } })
  const later = run.children.filter((c) => c.stepId !== 'each').map((c) => c.runId)
  expect(later).toHaveLength(3)
  expect(later.some((id) => first.children.some((c) => c.runId === id))).toBe(false)
})
