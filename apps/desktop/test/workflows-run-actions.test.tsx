import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowRun, WorkflowRunDetail, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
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
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const started = Date.now() - 30_000
const run = (status: WorkflowRun['status']): WorkflowRun => ({
  id: 'r1', worktreeId: 'w1', workflowId: 'repo:ship', name: 'Ship it', status, posture: 'gated', error: null, usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }, createdAt: started, updatedAt: started + 10_000,
})
const step = (stepId: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: `row-${stepId}`, runId: 'r1', idx: 0, stepId, name: `Step ${stepId}`, kind: 'terminal:command', status: 'pending', inputs: null, result: null,
  structured: null, sessionId: null, iteration: 0, error: null, usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }, createdAt: started, updatedAt: started, ...extra,
})
const detail = (summary: WorkflowRun, steps: WorkflowStep[]): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: [] }, inputs: {}, outputs: null, deadlineAt: null, parent: null, children: [], worktrees: [], steps,
})

function mount(summary: WorkflowRun, steps: WorkflowStep[], routes: Record<string, unknown> = {}) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'workflows', worktreeByProject: { p1: 'w1' } }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/workflows/catalog': { kinds: [] },
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [summary],
    '/v1/workflow-runs/r1': detail(summary, steps),
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const posts = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((call) => call.method === 'POST').map((call) => [call.path, call.body])
const button = (name: string) => screen.queryByRole('button', { name })

test('a live run can be cancelled from its footer, after a confirm', async () => {
  const fake = mount(run('running'), [step('test', { status: 'running' })])
  const cancel = await screen.findByRole('button', { name: 'Cancel run' })

  fireEvent.click(cancel)
  expect(posts(fake)).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Cancel run?' }))
  await waitFor(() => expect(posts(fake)).toEqual([['/v1/workflow-runs/r1/cancel', {}]]))

  fake.routes['/v1/worktrees/w1/workflow-runs'] = [run('cancelled')]
  fake.routes['/v1/workflow-runs/r1'] = detail(run('cancelled'), [step('test', { status: 'cancelled', error: 'Run cancelled.' })])
  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'r1', rootRunId: 'r1', status: 'cancelled' })
  await waitFor(() => expect(button('Cancel run')).toBeNull())
  expect(await screen.findByText('This step was cancelled')).toBeTruthy()
})

test('a running step can be stopped on its own, which fails it for a retry', async () => {
  const fake = mount(run('running'), [step('build', { status: 'done' }), step('test', { idx: 1, status: 'running' })])
  fireEvent.click(await screen.findByRole('button', { name: 'Stop step' }))
  await waitFor(() => expect(posts(fake)).toEqual([['/v1/workflow-runs/r1/kill', { stepId: 'test' }]]))

  fake.routes['/v1/worktrees/w1/workflow-runs'] = [run('failed')]
  fake.routes['/v1/workflow-runs/r1'] = detail(run('failed'), [step('build', { status: 'done' }), step('test', { idx: 1, status: 'failed', error: 'Stopped.' })])
  fake.emit('workflows:step-changed', { runId: 'r1', rootRunId: 'r1', stepId: 'test', status: 'failed' })
  await screen.findByText('This step failed')
  expect(screen.getByText('Stopped.')).toBeTruthy()
  expect(button('Retry')).toBeTruthy()

  fireEvent.click(screen.getByText('Step build'))
  await waitFor(() => expect(document.querySelector('.workflows-step-name')!.textContent).toBe('Step build'))
  expect(button('Stop step')).toBeNull()
})

test('a failed step offers Retry, and a refused retry says why', async () => {
  const fake = mount(run('failed'), [step('build', { status: 'done' }), step('test', { idx: 1, status: 'failed', error: 'The command exited 1.' })], {
    'POST /v1/workflow-runs/r1/retry': new Error('A running run cannot be retried.'),
  })
  expect(await screen.findByText('This step failed')).toBeTruthy()
  expect(button('Cancel run')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(posts(fake)).toEqual([['/v1/workflow-runs/r1/retry', { stepId: 'test' }]]))
  expect(await screen.findByText('A running run cannot be retried.')).toBeTruthy()

  fake.routes['POST /v1/workflow-runs/r1/retry'] = { ok: true }
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(posts(fake)).toHaveLength(2))
  await waitFor(() => expect(screen.queryByText('A running run cannot be retried.')).toBeNull())

  fireEvent.click(screen.getByText('Step build'))
  await waitFor(() => expect(button('Retry')).toBeNull())
})

test('a failed agent step can be retried with an edited prompt, which starts as the step’s own', async () => {
  const steps = [step('plan', { kind: 'agent', status: 'failed', error: 'Internal error' }), step('test', { idx: 1, status: 'failed', error: 'The command exited 1.' })]
  const fake = mount(run('failed'), steps, {
    '/v1/workflows/catalog': { kinds: [{ id: 'agent', pluginId: null, describe: { label: 'Ask an agent', description: '', icon: 'agent', runsAgent: true, fields: [], output: { description: '' } } }] },
    '/v1/workflow-runs/r1': { ...detail(run('failed'), steps), def: { formatVersion: 1, name: 'Ship it', steps: [{ id: 'plan', name: 'Step plan', prompt: 'Plan ${inputs.issue}' }, { id: 'test', name: 'Step test', kind: 'terminal:command' }] } },
    'POST /v1/workflow-runs/r1/retry': new Error('The original workflow deadline has expired. Start a fresh run.'),
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Edit prompt and retry' }))
  const prompt = await screen.findByLabelText('Prompt') as HTMLTextAreaElement
  expect(prompt.value).toBe('Plan ${inputs.issue}')
  const dialog = () => screen.queryByRole('dialog', { name: 'Retry with an edited prompt' })
  const retry = () => within(dialog()!).getByRole('button', { name: 'Retry' }) as HTMLButtonElement

  fireEvent.input(prompt, { target: { value: '  ' } })
  expect(retry().disabled).toBe(true)
  fireEvent.input(prompt, { target: { value: 'Plan it smaller' } })
  fireEvent.click(retry())
  expect(await within(dialog()!).findByText('The original workflow deadline has expired. Start a fresh run.')).toBeTruthy()

  fake.routes['POST /v1/workflow-runs/r1/retry'] = { ok: true }
  fireEvent.click(retry())
  await waitFor(() => expect(dialog()).toBeNull())
  expect(posts(fake)).toEqual([
    ['/v1/workflow-runs/r1/retry', { stepId: 'plan', prompt: 'Plan it smaller' }],
    ['/v1/workflow-runs/r1/retry', { stepId: 'plan', prompt: 'Plan it smaller' }],
  ])

  fireEvent.click(screen.getByText('Step test'))
  await waitFor(() => expect(document.querySelector('.workflows-step-name')!.textContent).toBe('Step test'))
  expect(button('Retry')).toBeTruthy()
  expect(button('Edit prompt and retry')).toBeNull()
})

test('recent runs drop a deleted worktree’s runs', async () => {
  const elsewhere: WorkflowRun = { ...run('done'), id: 'r2', worktreeId: 'w2' }
  const fake = mount(run('done'), [], { '/v1/workflow-runs?limit=10': [elsewhere, run('done')], '/v1/worktrees/w1/workflows': { workflows: [], errors: [] } })
  const flows = (await screen.findAllByTitle('Flows')).find((el) => el.classList.contains('section-item'))!
  fireEvent.click(flows)
  const recent = () => document.querySelectorAll('[aria-label="Recent runs"] .workflows-row')
  await waitFor(() => expect(recent()).toHaveLength(2))

  fake.routes['/v1/workflow-runs?limit=10'] = [run('done')]
  fake.emit('worktrees:changed', { projectId: 'p1' })
  await waitFor(() => expect(recent()).toHaveLength(1))
})
