import { cleanup, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { ChecksGateOutput, ChecksWaitProgress, WorkflowRun, WorkflowRunDetail, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetRuns()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }

const run = (extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: 'r1', worktreeId: 'w1', workflowId: 'repo:ship', name: 'Ship', status: 'running', posture: 'gated', error: null, usage, createdAt: Date.now() - 600_000, updatedAt: Date.now(), ...extra,
})
const gate = (extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: 'row-ci', runId: 'r1', idx: 0, stepId: 'ci', name: 'CI is green', kind: 'gate-policy', status: 'running', inputs: null, result: null,
  structured: null, sessionId: null, iteration: 0, error: null, usage, createdAt: Date.now() - 300_000, updatedAt: Date.now(), ...extra,
})
const detail = (summary: WorkflowRun, steps: WorkflowStep[]): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: [] }, inputs: {}, outputs: null, deadlineAt: null, parent: null, children: [], worktrees: [], steps,
})
const progress = (extra: Partial<ChecksWaitProgress> = {}): ChecksWaitProgress => ({ type: 'checks', headSha: 'abc1234def', running: 3, passed: 5, failed: 0, waitedMs: 0, ...extra })

function mount(summary: WorkflowRun, steps: WorkflowStep[]) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'workflows', worktreeByProject: { p1: 'w1' } }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/workflows/catalog': { kinds: [] },
    '/v1/settings': { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, needsInputSound: null },
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [summary],
    '/v1/workflow-runs/r1': detail(summary, steps),
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const waitingLine = () => document.querySelector('.workflows-checks-waiting')?.textContent
const facts = () => [...document.querySelectorAll('.workflows-checks-gate .g-facts dt')].map((term) => [term.textContent, term.nextElementSibling!.textContent])

test('a waiting checks gate shows how its checks stand as each read arrives, and counts its wait up from when it started', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const fake = mount(run(), [gate({ waitingSince: Date.now() - 240_000 })])
  await waitFor(() => expect(waitingLine()).toBe('Waiting for checks · 4m00s'))
  expect(document.querySelector('.workflows-step-kind')!.textContent).toBe('Check a policy')

  fake.emit('workflows:step-event', { runId: 'r1', stepId: 'ci', event: progress({ waitedMs: 240_000 }) })
  await waitFor(() => expect(waitingLine()).toBe('Waiting for checks: 3 running, 5 passed · 4m00s'))

  vi.advanceTimersByTime(65_000)
  await waitFor(() => expect(waitingLine()).toBe('Waiting for checks: 3 running, 5 passed · 5m05s'))

  fake.emit('workflows:step-event', { runId: 'other', stepId: 'ci', event: progress({ running: 9 }) })
  fake.emit('workflows:step-event', { runId: 'r1', stepId: 'ci', event: progress({ running: 1, passed: 6, failed: 1, waitedMs: 305_000 }) })
  await waitFor(() => expect(waitingLine()).toBe('Waiting for checks: 1 running, 6 passed, 1 failed · 5m05s'))
})

test('a waiting checks gate without its checkpoint yet counts from what the gate said it had waited', async () => {
  const fake = mount(run(), [gate()])
  await waitFor(() => expect(waitingLine()).toBe('Waiting for checks'))
  fake.emit('workflows:step-event', { runId: 'r1', stepId: 'ci', event: progress({ waitedMs: 72_000 }) })
  await waitFor(() => expect(waitingLine()).toBe('Waiting for checks: 3 running, 5 passed · 1m12s'))
})

test('a checks gate that passed lists the head commit and the checks it saw', async () => {
  const result: ChecksGateOutput = { pass: true, headSha: 'abc1234def', checks: { passed: ['lint', 'test'], failed: [], pending: [] } }
  mount(run({ status: 'done' }), [gate({ status: 'done', result, waitingSince: Date.now() - 60_000 })])
  await waitFor(() => expect(facts()).toEqual([['Head commit', 'abc1234'], ['Passed', 'lint, test']]))
  expect(waitingLine()).toBeUndefined()
  expect(document.querySelector('.workflows-checks-gate .workflows-gate-outcome')!.textContent).toBe('Every check passed.')
})

test('a checks gate that failed lists the checks that failed and those still running, beside the error', async () => {
  const result: ChecksGateOutput = { pass: false, headSha: 'def4567abc', checks: { passed: ['lint'], failed: ['test'], pending: ['e2e', 'deploy'] } }
  const error = "Checks didn't finish within 60 minutes. Still running:\n- e2e: IN_PROGRESS\n- deploy: PENDING"
  mount(run({ status: 'failed' }), [gate({ status: 'failed', result, error })])
  await waitFor(() => expect(facts()).toEqual([['Head commit', 'def4567'], ['Passed', 'lint'], ['Failed', 'test'], ['Still running', 'e2e, deploy']]))
  expect(screen.getByText('This step failed')).toBeTruthy()
  expect(document.querySelector('.workflows-checks-gate .workflows-gate-outcome')).toBeNull()
})

test('a checks gate that failed before it saw any checks shows only why', async () => {
  mount(run({ status: 'failed' }), [gate({ status: 'failed', error: 'No pull request is linked.' })])
  await screen.findByText('No pull request is linked.')
  expect(facts()).toEqual([])
  expect(waitingLine()).toBeUndefined()
})

test('a retried checks gate drops the last attempt’s counts', async () => {
  const fake = mount(run(), [gate({ waitingSince: Date.now() - 60_000 })])
  await waitFor(() => expect(waitingLine()).toMatch(/^Waiting for checks · /))
  fake.emit('workflows:step-event', { runId: 'r1', stepId: 'ci', event: progress() })
  await waitFor(() => expect(waitingLine()).toMatch(/^Waiting for checks: 3 running, 5 passed · /))

  fake.routes['/v1/workflow-runs/r1'] = detail(run(), [gate({ waitingSince: Date.now() })])
  fake.emit('workflows:step-changed', { runId: 'r1', rootRunId: 'r1', stepId: 'ci', status: 'failed' })
  fake.emit('workflows:step-changed', { runId: 'r1', rootRunId: 'r1', stepId: 'ci', status: 'running' })
  await waitFor(() => expect(waitingLine()).toMatch(/^Waiting for checks · /))
})
