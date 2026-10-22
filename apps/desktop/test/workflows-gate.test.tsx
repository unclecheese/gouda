import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowRun, WorkflowRunDetail, WorkflowRunNotice, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { playNeedsInputChime } from '../src/state/chime.ts'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

vi.mock('../src/state/chime.ts', () => ({ playNeedsInputChime: vi.fn() }))

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetRuns()
  vi.mocked(playNeedsInputChime).mockClear()
})
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const run: WorkflowRun = {
  id: 'r1', worktreeId: 'w1', workflowId: 'repo:ship', name: 'Ship', status: 'gated', posture: 'gated', error: null, usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }, createdAt: Date.now() - 5_000, updatedAt: Date.now(),
}
const gate = (extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: 'row-ok', runId: 'r1', idx: 0, stepId: 'ok', name: 'Approve the release', kind: 'gate-human', status: 'waiting-gate', inputs: null, result: null,
  structured: null, sessionId: null, iteration: 0, error: null, usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }, createdAt: Date.now() - 2_000, updatedAt: Date.now(), ...extra,
})
const detail = (summary: WorkflowRun, steps: WorkflowStep[]): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: [] }, inputs: {}, outputs: null, deadlineAt: null, parent: null, children: [], worktrees: [], steps,
})

function mount(routes: Record<string, unknown> = {}, sound: boolean | null = null) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'workflows', worktreeByProject: { p1: 'w1' } }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/workflows/catalog': { kinds: [] },
    '/v1/settings': { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, needsInputSound: sound },
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [run],
    '/v1/workflow-runs/r1': detail(run, [gate()]),
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const gateCalls = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((call) => call.path === '/v1/workflow-runs/r1/gate').map((call) => call.body)

test('a waiting gate reads "Waiting for you", and Approve answers it', async () => {
  const fake = mount()
  await screen.findByText('Waiting for you.')
  expect(document.querySelector('.workflows-step-meta')!.textContent).toMatch(/^Needs you · /)

  fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
  await waitFor(() => expect(gateCalls(fake)).toEqual([{ stepId: 'ok', approved: true }]))

  fake.routes['/v1/workflow-runs/r1'] = detail({ ...run, status: 'running' }, [gate({ status: 'done', result: { approved: true } })])
  fake.emit('workflows:step-changed', { runId: 'r1', rootRunId: 'r1', stepId: 'ok', status: 'done' })
  await screen.findByText('Approved.')
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
})

test('Reject asks "Reject?" before it answers', async () => {
  const fake = mount()
  const reject = await screen.findByRole('button', { name: 'Reject' })
  fireEvent.click(reject)
  expect(reject.textContent).toBe('Reject?')
  expect(gateCalls(fake)).toEqual([])

  fireEvent.click(reject)
  await waitFor(() => expect(gateCalls(fake)).toEqual([{ stepId: 'ok', approved: false }]))

  fake.routes['/v1/workflow-runs/r1'] = detail({ ...run, status: 'failed' }, [gate({ status: 'failed', error: 'Rejected at the human gate.' })])
  fake.emit('workflows:step-changed', { runId: 'r1', rootRunId: 'r1', stepId: 'ok', status: 'failed' })
  await screen.findByText('Rejected.')
  expect(screen.getByText('Rejected at the human gate.')).toBeTruthy()
})

test('an answer that lost to another one says so', async () => {
  mount({ 'POST /v1/workflow-runs/r1/gate': new ApiError(409, 'gate_resolved', 'This gate was already answered.') })
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
  await screen.findByText('This gate was already answered.')
})

test('a gate an autonomous run passed through says why nobody was asked', async () => {
  const auto = { ...run, status: 'done' as const, posture: 'autonomous' as const }
  mount({ '/v1/worktrees/w1/workflow-runs': [auto], '/v1/workflow-runs/r1': detail(auto, [gate({ status: 'done', result: { approved: 'autonomous' } })]) })
  await screen.findByText('Approved on its own, because this run skips approvals.')
})

const notice = (kind: WorkflowRunNotice['kind'], message: string): WorkflowRunNotice => ({ worktreeId: 'w1', runId: 'r1', kind, message })

test('a run that needs you chimes and says so, and a finished run says how it went', async () => {
  const fake = mount()
  await screen.findByText('Waiting for you.')

  fake.emit('workflows:notice', { ...notice('gate', 'Ship needs you: Approve the release'), stepId: 'ok' })
  expect(playNeedsInputChime).toHaveBeenCalledTimes(1)
  fake.emit('workflows:notice', notice('run-done', 'Ship finished'))
  fake.emit('workflows:notice', notice('run-failed', 'Ship stopped at a limit'))
  fake.emit('workflows:notice', { worktreeId: 'w1', workflowId: 'repo:ship', kind: 'trigger-skipped', message: "Ship wasn't started: no PR" })
  expect(playNeedsInputChime).toHaveBeenCalledTimes(1)

  const toasts = () => [...document.querySelectorAll('.g-toast')].map((toast) => [toast.getAttribute('data-kind'), toast.textContent])
  await waitFor(() => expect(toasts()).toEqual([
    ['info', 'Ship needs you: Approve the release'],
    ['info', 'Ship finished'],
    ['error', 'Ship stopped at a limit'],
    ['error', "Ship wasn't started: no PR"],
  ]))
})

test('a gate stays quiet when the needs-input sound is off', async () => {
  const fake = mount({}, false)
  await screen.findByText('Waiting for you.')
  fake.emit('workflows:notice', notice('gate', 'Ship needs you: Approve the release'))
  expect(playNeedsInputChime).not.toHaveBeenCalled()
  await screen.findByText('Ship needs you: Approve the release')
})

test('a workflow session that stops to ask chimes once, for the run’s notice and not again for the session', async () => {
  const asking: Session = {
    id: 's1', worktreeId: 'w1', title: 'Plan · Ship', harness: 'claude', acpSessionId: null, state: 'running', order: 0, createdAt: 0, closedAt: null,
    origin: { kind: 'workflow', runId: 'r1', stepId: 'plan' },
  }
  const fake = mount({ '/v1/sessions': [asking], '/v1/sessions/s1/events': [], '/v1/sessions/s1/commands': [] })
  await screen.findByText('Waiting for you.')

  fake.emit('agents:session', { ...asking, state: 'needs_input' })
  fake.emit('workflows:notice', { ...notice('gate', 'Ship needs you: Plan'), stepId: 'plan' })
  expect(playNeedsInputChime).toHaveBeenCalledTimes(1)
})
