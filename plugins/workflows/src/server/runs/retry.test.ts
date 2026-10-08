import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { EventBus } from '@gouda/server/events.ts'
import type { WorkflowDef, WorkflowStepDef, WorkflowStepStatus } from '../../contract.ts'
import { WorkflowStore } from '../store.ts'
import { retryStep } from './retry.ts'
import { RunState } from './state.ts'

const stores: Array<{ store: WorkflowStore; dir: string }> = []
afterEach(() => {
  for (const { store, dir } of stores.splice(0)) {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const step = (id: string, after?: string[]): WorkflowStepDef => ({ id, name: id, kind: 'test:scripted', ...(after ? { after } : {}) })

/** A run of `steps`, settled as `status` with each step in the status given. */
function runWith(steps: WorkflowStepDef[], status: 'failed' | 'done' | 'completed-with-failures', rows: Record<string, WorkflowStepStatus>) {
  const dir = mkdtempSync(join(tmpdir(), 'gouda-retry-'))
  const store = new WorkflowStore(dir)
  stores.push({ store, dir })
  const state = new RunState(store, new EventBus())
  const def: WorkflowDef = { formatVersion: 1, name: 'Retry', steps }
  const runId = store.createRun({ worktreeId: 'w1', workflowId: 'repo:retry', def, inputs: {}, deadlineAt: null })
  for (const row of state.steps(runId)) state.setStep(row.id, { status: rows[row.stepId] ?? 'pending' })
  state.setRun(runId, { status, error: 'it broke' })
  const statuses = () => Object.fromEntries(state.steps(runId).map((row) => [row.stepId, row.status]))
  return { state, runId, statuses }
}

test('a retry brings back the steps skipped only because of the failed one, and leaves the rest', () => {
  // `fix` fed both `left` and the join; `other` is skipped through its own branch and stays skipped.
  const { state, runId, statuses } = runWith(
    [step('fix', []), step('left', ['fix']), step('side', []), step('other', ['side']), step('join', ['left', 'other'])],
    'failed',
    { fix: 'failed', left: 'skipped', side: 'done', other: 'skipped', join: 'skipped' },
  )
  expect(retryStep(state, runId, 'fix')).toEqual({ outcome: 'retried', runIds: [runId] })
  expect(statuses()).toEqual({ fix: 'pending', left: 'pending', side: 'done', other: 'skipped', join: 'skipped' })
  expect(state.run(runId)).toMatchObject({ status: 'running', error: null })
})

test('a retry is refused for a step that has not failed, a live or finished run, and an expired deadline', () => {
  const failed = runWith([step('a'), step('b')], 'failed', { a: 'done', b: 'failed' })
  expect(retryStep(failed.state, failed.runId, 'a')).toEqual({ outcome: 'refused', error: 'Select a failed step to retry; this step is done.' })
  expect(retryStep(failed.state, failed.runId, 'nope')).toEqual({ outcome: 'not-found' })
  failed.state.setRun(failed.runId, { deadlineAt: 1_000 })
  expect(retryStep(failed.state, failed.runId, 'b', undefined, 2_000)).toEqual({ outcome: 'refused', error: 'The original workflow deadline has expired. Start a fresh run.' })
  expect(failed.statuses()).toEqual({ a: 'done', b: 'failed' })

  const done = runWith([step('a')], 'done', { a: 'failed' })
  expect(retryStep(done.state, done.runId, 'a')).toEqual({ outcome: 'refused', error: 'A done run cannot be retried.' })
})

test('a retried step that loops starts a fresh allowance of iterations in the same session', () => {
  const { state, runId } = runWith([step('fix')], 'failed', { fix: 'safety-rail' })
  const row = state.steps(runId)[0]!
  state.setStep(row.id, { iteration: 3, sessionId: 's1' })
  state.setRun(runId, { status: 'safety-rail' })
  expect(retryStep(state, runId, 'fix')).toEqual({ outcome: 'retried', runIds: [runId] })
  expect(state.steps(runId)[0]).toMatchObject({ status: 'pending', iteration: 0, sessionId: 's1' })
})

test('retrying a step that finished with failures runs the steps after it again, on what it puts out next', () => {
  const { state, runId, statuses } = runWith(
    [step('each', []), step('check', ['each']), step('yes', ['check']), step('no', ['check']), step('side', [])],
    'completed-with-failures',
    { each: 'completed-with-failures', check: 'done', yes: 'done', no: 'skipped', side: 'done' },
  )
  expect(retryStep(state, runId, 'each')).toEqual({ outcome: 'retried', runIds: [runId] })
  expect(statuses()).toEqual({ each: 'pending', check: 'pending', yes: 'pending', no: 'pending', side: 'done' })
})
