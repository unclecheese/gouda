import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { WorkflowRunDetail } from '../src/contract.ts'
import { boot, flow, runIs, scripted, statuses, stepIs, tempFolder } from './support.ts'

const child = (id: string, name: string, workflow: string, extra = '') => `
[[steps]]
id = "${id}"
name = "${name}"
kind = "workflow"
workflow = "${workflow}"
${extra}
`

const GATE = '[[steps]]\nid = "ok"\nname = "Approve"\nkind = "gate-human"\n'

const childOf = async (read: (id: string) => Promise<WorkflowRunDetail>, parent: WorkflowRunDetail, index = 0) => read(parent.children[index]!.runId)

test('cancelling a run cancels its live child runs, all the way down', async () => {
  const { svc, log, write, start, until, read } = await boot()
  write('inner', flow('Inner', scripted('wait', 'hang = true')))
  write('middle', flow('Middle', child('inner', 'Inner', 'inner')))
  write('outer', flow('Outer', `${child('middle', 'Middle', 'middle')}${scripted('after', 'say = "never"')}`))
  const runId = await start('repo:outer')
  const middle = await childOf(read, await until(runId, (run) => run.children.length > 0))
  const inner = await until((await waitFor(async () => (await read(middle.id)).children[0]))!.runId, stepIs('wait', 'running'))

  expect(await svc.post(`/v1/workflow-runs/${runId}/cancel`)).toEqual({ status: 200, body: { ok: true } })

  const outer = await until(runId, runIs('cancelled'))
  expect(statuses(outer)).toEqual([['middle', 'cancelled'], ['after', 'cancelled']])
  expect((await read(middle.id)).status).toBe('cancelled')
  expect(await read(inner.id)).toMatchObject({ status: 'cancelled', error: 'Run cancelled.' })
  await waitFor(async () => log.includes('aborted wait'))
})

test('a run that halts on another step cancels the child runs it started', async () => {
  const { write, start, settled, until, read } = await boot()
  write('lint', flow('Lint', scripted('wait', 'hang = true')))
  write('ship', flow('Ship', `${child('lint', 'Lint it', 'lint')}${scripted('boom', 'delayMs = 50\nfail = "broke"', 'after = []')}`))
  const runId = await start('repo:ship')

  const parent = await settled(runId)

  expect(parent.status).toBe('failed')
  expect(statuses(parent)).toEqual([['lint', 'cancelled'], ['boom', 'failed']])
  expect((await until(parent.children[0]!.runId, runIs('cancelled'))).steps[0]!.status).toBe('cancelled')
  expect((await read(runId)).status).toBe('failed')
})

test('stopping a waiting workflow step cancels its child and fails the step, and a retry picks the child back up', async () => {
  const { svc, log, write, start, until, read } = await boot()
  write('lint', flow('Lint', `${scripted('a', 'say = "one"')}${scripted('b', 'hang = true')}`))
  write('ship', flow('Ship', `${child('lint', 'Lint it', 'lint')}${scripted('deploy', 'say = "shipped"')}`))
  const runId = await start('repo:ship')
  const waiting = await until(runId, (run) => stepIs('lint', 'waiting-children')(run) && run.children.length > 0)
  const lintId = waiting.children[0]!.runId
  await until(lintId, stepIs('b', 'running'))

  expect(await svc.post(`/v1/workflow-runs/${runId}/kill`, { stepId: 'lint' })).toEqual({ status: 200, body: { ok: true } })

  const failed = await until(runId, runIs('failed'))
  expect(failed.error).toBe("Step 'Lint it': Stopped.")
  expect(failed.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([['lint', 'failed', 'Stopped.'], ['deploy', 'pending', null]])
  expect(statuses(await until(lintId, runIs('cancelled')))).toEqual([['a', 'done'], ['b', 'cancelled']])
  await waitFor(async () => log.includes('aborted b'))

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'lint' })).toEqual({ status: 200, body: { ok: true } })

  const lint = await until(lintId, (run) => run.status === 'running' && stepIs('b', 'running')(run))
  expect(statuses(lint)).toEqual([['a', 'done'], ['b', 'running']])
  expect(log.filter((line) => line === 'start a')).toHaveLength(1)
  expect(log.filter((line) => line.startsWith('start b'))).toHaveLength(2)
  const parent = await read(runId)
  expect(parent).toMatchObject({ status: 'running', error: null })
  expect(statuses(parent)).toEqual([['lint', 'waiting-children'], ['deploy', 'pending']])
  expect(parent.children.map((c) => c.runId)).toEqual([lintId])
})

test('retrying a workflow step retries its failed child from the failed step, in the same child run', async () => {
  const { svc, log, write, start, settled, until } = await boot()
  write('lint', flow('Lint', `${scripted('a', 'say = "one"')}${scripted('b', 'failFirst = true\nsay = "fixed"')}${scripted('c', 'say = "three"')}`))
  write('ship', flow('Ship', `${child('lint', 'Lint it', 'lint')}${scripted('deploy', 'say = "shipped"')}`))
  const runId = await start('repo:ship')
  const failed = await settled(runId)
  expect(failed.status).toBe('failed')
  const lintId = failed.children[0]!.runId

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'lint' })).toEqual({ status: 200, body: { ok: true } })

  const parent = await until(runId, runIs('done'))
  expect(statuses(parent)).toEqual([['lint', 'done'], ['deploy', 'done']])
  expect(parent.children.map((c) => [c.runId, c.status])).toEqual([[lintId, 'done']])
  expect(statuses(await until(lintId, runIs('done')))).toEqual([['a', 'done'], ['b', 'done'], ['c', 'done']])
  expect(log.filter((line) => line.startsWith('start '))).toEqual(['start a', 'start b after a=one', 'start b after a=one', 'start c after b=fixed', 'start deploy after lint=' + JSON.stringify(parent.steps[0]!.structured)])
  expect((await svc.get(`/v1/worktrees/${parent.worktreeId}/workflow-runs`)).body).toHaveLength(2)
})

test('retrying the failed step inside a child reopens the steps waiting on it, up to the root', async () => {
  const { svc, write, start, settled, until, read } = await boot()
  write('inner', flow('Inner', scripted('flaky', 'failFirst = true\nsay = "ok"')))
  write('middle', flow('Middle', child('inner', 'Inner', 'inner')))
  write('outer', flow('Outer', `${child('middle', 'Middle', 'middle')}${scripted('after', 'say = "done"')}`))
  const runId = await start('repo:outer')
  const outer = await settled(runId)
  expect(outer.status).toBe('failed')
  const middle = await childOf(read, outer)
  const inner = await childOf(read, middle)
  expect([middle.status, inner.status]).toEqual(['failed', 'failed'])

  expect(await svc.post(`/v1/workflow-runs/${inner.id}/retry`, { stepId: 'flaky' })).toEqual({ status: 200, body: { ok: true } })

  const done = await until(runId, runIs('done'))
  expect(statuses(done)).toEqual([['middle', 'done'], ['after', 'done']])
  expect(done.children.map((c) => c.runId)).toEqual([middle.id])
  expect((await read(middle.id)).children.map((c) => [c.runId, c.status])).toEqual([[inner.id, 'done']])
  expect((await svc.get(`/v1/worktrees/${done.worktreeId}/workflow-runs`)).body).toHaveLength(3)
})

test('a retry brings back the sibling child runs the halt cancelled, from where they stopped', async () => {
  const { svc, log, write, start, settled, until } = await boot()
  write('flaky', flow('Flaky', scripted('x', 'delayMs = 50\nfailFirst = true\nsay = "ok"')))
  write('slow', flow('Slow', `${scripted('a', 'say = "one"')}${scripted('b', 'hang = true')}`))
  write('ship', flow('Ship', `${child('flaky', 'Flaky', 'flaky')}${child('slow', 'Slow', 'slow', 'after = []')}`))
  const runId = await start('repo:ship')
  const failed = await settled(runId)
  expect(statuses(failed)).toEqual([['flaky', 'failed'], ['slow', 'cancelled']])
  const [flakyId, slowId] = failed.children.map((c) => c.runId)
  expect(statuses(await until(slowId!, runIs('cancelled')))).toEqual([['a', 'done'], ['b', 'cancelled']])

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'flaky' })).toEqual({ status: 200, body: { ok: true } })

  await until(slowId!, stepIs('b', 'running'))
  const parent = await until(runId, (run) => stepIs('flaky', 'done')(run) && stepIs('slow', 'waiting-children')(run))
  expect(parent.children.map((c) => [c.runId, c.status])).toEqual([[flakyId, 'done'], [slowId, 'running']])
  expect(log.filter((line) => line === 'start a')).toHaveLength(1)
})

test('a retry that would reopen a child past its deadline is refused, and nothing moves', async () => {
  const { svc, write, start, settled, read } = await boot()
  write('lint', `format_version = 1\nname = "Lint"\nmax_wall_time_ms = 50\n${scripted('wait', 'hang = true')}`)
  write('ship', flow('Ship', child('lint', 'Lint it', 'lint')))
  const runId = await start('repo:ship')
  const failed = await settled(runId)
  expect(failed).toMatchObject({ status: 'failed', error: "Step 'Lint it': Child run 'Lint' stopped at a limit: Safety rail: workflow deadline exhausted." })

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'lint' })).toEqual({
    status: 409, body: { error: 'not_retryable', message: "Child run 'Lint': The original workflow deadline has expired. Start a fresh run." },
  })
  expect(statuses(await read(runId))).toEqual([['lint', 'failed']])
  expect((await read(failed.children[0]!.runId)).status).toBe('safety-rail')
})

test('a child’s deadline is the sooner of its own and what its parent has left', async () => {
  const { write, start, until, read, settled } = await boot()
  write('long', `format_version = 1\nname = "Long"\nmax_wall_time_ms = 600000\n${scripted('wait', 'hang = true')}`)
  write('short', `format_version = 1\nname = "Short"\nmax_wall_time_ms = 150\n${scripted('wait', 'hang = true')}`)
  write('ship', `format_version = 1\nname = "Ship"\nmax_wall_time_ms = 300\n${child('long', 'Long', 'long')}${child('short', 'Short', 'short', 'after = []')}`)
  const runId = await start('repo:ship')
  const parent = await until(runId, (run) => run.children.length === 2)
  const [long, short] = await Promise.all(parent.children.map((c) => read(c.runId)))

  expect(long!.deadlineAt).toBe(parent.deadlineAt)
  expect(short!.deadlineAt).toBeLessThan(parent.deadlineAt!)
  expect(short!.deadlineAt).toBeGreaterThan(Date.now() - 1000)

  expect((await settled(runId)).status).not.toBe('done')
  expect((await settled(long!.id)).status).not.toBe('done')
})

test('a root’s whole tree starts at most max_children child runs, and the next one stops at a limit', async () => {
  const { write, start, settled, read } = await boot()
  write('leaf', flow('Leaf', scripted('x', 'say = "leaf"')))
  write('pair', flow('Pair', `${child('one', 'One', 'leaf')}${child('two', 'Two', 'leaf')}`))
  write('ship', `format_version = 1\nname = "Ship"\nmax_children = 3\n${child('pair', 'Pair', 'pair')}${child('more', 'More', 'leaf')}`)

  const parent = await settled(await start('repo:ship'))

  expect(parent).toMatchObject({ status: 'safety-rail', error: "Step 'More': Child run limit reached: 3 of 3 child runs started." })
  expect(statuses(parent)).toEqual([['pair', 'done'], ['more', 'safety-rail']])
  expect(parent.children).toHaveLength(1)
  expect((await read(parent.children[0]!.runId)).children).toHaveLength(2)
})

/** A parent waiting on a gated child, stopped, with `edit` run against its database before the second start. */
async function restartWaiting(edit: (db: DatabaseSync, ids: { runId: string; lintId: string }) => void) {
  const dataDir = tempFolder('gouda-restart-')
  const first = await boot({ dataDir })
  first.write('lint', flow('Lint', `${GATE}${scripted('check', 'say = "clean"')}`))
  first.write('ship', flow('Ship', child('lint', 'Lint it', 'lint')))
  const runId = await first.start('repo:ship')
  const lintId = (await first.until(runId, runIs('gated'))).children[0]!.runId
  await first.svc.close()
  const db = new DatabaseSync(join(dataDir, 'workflows.sqlite'))
  edit(db, { runId, lintId })
  db.close()
  const second = await boot({ dataDir, home: first.home })
  return { ...second, runId, lintId, worktree: first.worktree }
}

test('a restart caught between starting a child and recording it re-attaches to that child', async () => {
  const { svc, runId, lintId, until, worktree } = await restartWaiting((db, { runId }) => {
    db.prepare("UPDATE workflow_steps SET status = 'running' WHERE run_id = ?").run(runId)
    db.prepare("UPDATE workflow_dispatches SET state = 'worktree-ready' WHERE parent_run_id = ?").run(runId)
  })

  await until(runId, (run) => stepIs('lint', 'waiting-children')(run) && run.status === 'gated')
  await svc.post(`/v1/workflow-runs/${lintId}/gate`, { stepId: 'ok', approved: true })

  const parent = await until(runId, runIs('done'))
  expect(parent.children.map((c) => c.runId)).toEqual([lintId])
  expect((await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body).toHaveLength(2)
})

test('a restart that finds a waiting step’s child never started starts it under the id its dispatch reserved', async () => {
  const { svc, runId, lintId, until, worktree } = await restartWaiting((db, { lintId }) => {
    db.prepare('DELETE FROM workflow_steps WHERE run_id = ?').run(lintId)
    db.prepare('DELETE FROM workflow_runs WHERE id = ?').run(lintId)
    db.prepare("UPDATE workflow_dispatches SET state = 'reserved', worktree_id = NULL WHERE child_run_id = ?").run(lintId)
  })

  await until(lintId, runIs('gated'))
  await svc.post(`/v1/workflow-runs/${lintId}/gate`, { stepId: 'ok', approved: true })

  const parent = await until(runId, runIs('done'))
  expect(parent.children.map((c) => c.runId)).toEqual([lintId])
  expect((await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body).toHaveLength(2)
})
