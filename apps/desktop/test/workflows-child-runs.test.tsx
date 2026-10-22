import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowCatalog, WorkflowChildRun, WorkflowRun, WorkflowRunDetail, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
import { BUILTIN_STEP_DESCRIPTIONS } from '@gouda/plugin-workflows/step-fields.ts'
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
const worktree = (id: string, name: string, isPrimary = false): Worktree => ({
  id, projectId: 'p1', name, branch: name, path: `/code/alpha.worktrees/${name}`, isPrimary, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
})

const started = Date.now() - 60_000
const nothing = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }
const run = (id: string, name: string, extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id, worktreeId: 'w1', workflowId: `repo:${id}`, name, status: 'running', posture: 'gated', error: null, usage: nothing, createdAt: started, updatedAt: started, ...extra,
})
const step = (runId: string, stepId: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: `${runId}-${stepId}`, runId, idx: 0, stepId, name: `Step ${stepId}`, kind: 'workflow', status: 'pending', inputs: null, result: null,
  structured: null, sessionId: null, iteration: 0, error: null, usage: nothing, createdAt: started, updatedAt: started, ...extra,
})
const detail = (summary: WorkflowRun, steps: WorkflowStep[], extra: Partial<WorkflowRunDetail> = {}): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: [] }, inputs: {}, outputs: null, deadlineAt: null, parent: null, children: [], worktrees: [], steps, ...extra,
})
const childRun = (runId: string, name: string, extra: Partial<WorkflowChildRun> = {}): WorkflowChildRun => ({
  stepId: 'lint', key: null, runId, worktreeId: 'w1', name, status: 'running', error: null, result: null, outputs: null, usage: nothing, ...extra,
})
const catalog: WorkflowCatalog = {
  kinds: ['workflow', 'for-each'].map((id) => ({ id, pluginId: null, describe: BUILTIN_STEP_DESCRIPTIONS[id]! })),
}

function mount(routes: Record<string, unknown>) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'workflows', worktreeByProject: { p1: 'w1' } }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree('w1', 'main', true), worktree('w2', 'feature')], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/workflows/catalog': catalog, '/v1/workflow-runs/worktrees': ['w1', 'w2'],
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const children = () => screen.getByLabelText('Child runs')
const childRows = () => [...children().querySelectorAll<HTMLElement>('.workflows-child')]
const stepName = () => document.querySelector('.workflows-step-name')?.textContent
const runNames = () => [...document.querySelectorAll('[aria-label="Workflow runs"] .workflows-row-name')].map((row) => row.textContent)

const ship = run('parent', 'Ship', { createdAt: started - 1_000 })
const lint = run('child', 'Lint')
const parentDetail = (lintChild: Partial<WorkflowChildRun> = {}, lintStep: Partial<WorkflowStep> = {}) =>
  detail(ship, [step('parent', 'lint', { name: 'Lint it', status: 'waiting-children', ...lintStep })], { children: [childRun('child', 'Lint', lintChild)] })
const childDetail = detail(lint, [step('child', 'check', { kind: 'test:other', status: 'running' })], {
  parent: { runId: 'parent', worktreeId: 'w1', name: 'Ship', stepId: 'lint', stepName: 'Lint it' },
})

test('a workflow step lists its child run, which opens with a line back to the run and step that started it', async () => {
  mount({
    '/v1/worktrees/w1/workflow-runs': [lint, ship],
    '/v1/workflow-runs/parent': parentDetail(),
    '/v1/workflow-runs/child': childDetail,
  })
  fireEvent.click(await screen.findByText('Ship'))
  await waitFor(() => expect(stepName()).toBe('Lint it'))
  expect(document.querySelector('.workflows-step-kind')!.textContent).toBe('Run a workflow')
  expect(document.querySelector('.workflows-step-meta')!.textContent).toMatch(/^Waiting on child runs · /)
  expect(children().querySelector('.workflows-children-head')!.textContent).toBe('Child runs · 0 of 1 done')
  expect(childRows().map((row) => row.querySelector('.workflows-child-name')!.textContent)).toEqual(['Lint'])
  expect(within(childRows()[0]!).getByText('Running')).toBeTruthy()

  fireEvent.click(within(childRows()[0]!).getByText('Open run'))
  await waitFor(() => expect(stepName()).toBe('Step check'))
  const lineage = document.querySelector('.workflows-lineage')!
  expect(lineage.textContent).toBe('Started by Ship · Lint it')

  fireEvent.click(within(lineage as HTMLElement).getByText('Ship'))
  await waitFor(() => expect(stepName()).toBe('Lint it'))
  expect(document.querySelector('.workflows-lineage')).toBeNull()
})

test('a child run finishing redraws the step that waits on it, with what it spent, and its result and outputs folded away', async () => {
  const fake = mount({
    '/v1/worktrees/w1/workflow-runs': [lint, ship],
    '/v1/workflow-runs/parent': parentDetail(),
    '/v1/workflow-runs/child': childDetail,
  })
  fireEvent.click(await screen.findByText('Ship'))
  await waitFor(() => expect(childRows()).toHaveLength(1))

  fake.routes['/v1/workflow-runs/parent'] = parentDetail(
    {
      status: 'failed', error: "Step 'Step check': 2 problems", result: 'checked 4 files', outputs: { verdict: 'dirty' },
      usage: { inputTokens: 12_000, cacheReadTokens: 0, outputTokens: 3_000, costUsd: 0.42, turns: 3 },
    },
    { status: 'failed', error: "Child run 'Lint' failed: Step 'Step check': 2 problems" },
  )
  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'child', rootRunId: 'parent', status: 'failed' })

  await waitFor(() => expect(within(childRows()[0]!).queryByText('Failed')).toBeTruthy())
  const row = childRows()[0]!
  expect(children().querySelector('.workflows-children-head')!.textContent).toBe('Child runs · 0 of 1 done')
  expect(row.querySelector('.workflows-child-usage')!.textContent).toBe('$0.42 · 3 turns · 12k in, 3k out')
  expect(row.querySelector('.workflows-child-error')!.textContent).toBe("Step 'Step check': 2 problems")
  expect(screen.getByText('This step failed')).toBeTruthy()
  expect(row.querySelector('.workflows-code')).toBeNull()

  fireEvent.click(within(row).getByText('Result'))
  expect(row.querySelector('.workflows-code')!.textContent).toBe('checked 4 files')
  expect(row.querySelector('.workflows-output-name')!.textContent).toBe('verdict')
  expect(row.querySelector('.workflows-output-value')!.textContent).toBe('dirty')
})

test('a step with no child run yet says so', async () => {
  mount({
    '/v1/worktrees/w1/workflow-runs': [ship],
    '/v1/workflow-runs/parent': detail(ship, [step('parent', 'lint', { name: 'Lint it' })]),
  })
  await waitFor(() => expect(stepName()).toBe('Lint it'))
  expect(screen.getByText('No child runs yet.')).toBeTruthy()
})

test('opening a child run in another worktree switches to that worktree’s Workflows tool at the run', async () => {
  const away = run('away', 'Lint', { worktreeId: 'w2' })
  mount({
    '/v1/worktrees/w1/workflow-runs': [ship],
    '/v1/workflow-runs/parent': parentDetail({ runId: 'away', worktreeId: 'w2' }),
    '/v1/worktrees/w2/workflow-runs': [run('other', 'Other', { worktreeId: 'w2', createdAt: Date.now() }), away],
    '/v1/workflow-runs/away': { ...childDetail, ...away },
    '/v1/workflow-runs/other': detail(run('other', 'Other', { worktreeId: 'w2' }), []),
  })
  await waitFor(() => expect(childRows()).toHaveLength(1))

  fireEvent.click(within(childRows()[0]!).getByText('Open run'))

  await waitFor(() => expect(runNames()).toEqual(['Other', 'Lint']))
  await waitFor(() => expect(stepName()).toBe('Step check'))
  expect(document.querySelector('[aria-label="Workflow runs"] [data-selected] .workflows-row-name')!.textContent).toBe('Lint')
})

test('the run footer’s spend keeps up with its child run’s steps as they finish', async () => {
  const fake = mount({
    '/v1/worktrees/w1/workflow-runs': [lint, ship],
    '/v1/workflow-runs/parent': parentDetail(),
    '/v1/workflow-runs/child': childDetail,
  })
  fireEvent.click(await screen.findByText('Ship'))
  await waitFor(() => expect(childRows()).toHaveLength(1))
  expect(document.querySelector('.workflows-footer-usage')).toBeNull()

  const usage = { inputTokens: 2_000, cacheReadTokens: 0, outputTokens: 500, costUsd: 0.05, turns: 1 }
  fake.routes['/v1/workflow-runs/parent'] = { ...parentDetail({ usage }, { usage }), usage }
  fake.emit('workflows:step-changed', { runId: 'child', rootRunId: 'parent', stepId: 'check', status: 'done' })

  await waitFor(() => expect(document.querySelector('.workflows-footer-usage')?.textContent).toBe('$0.05 · 1 turn · 2k in, 500 out'))
})

test('a root’s spend keeps up with a grandchild’s steps, which its own children don’t list', async () => {
  const fake = mount({
    '/v1/worktrees/w1/workflow-runs': [lint, ship],
    '/v1/workflow-runs/parent': parentDetail(),
    '/v1/workflow-runs/child': childDetail,
  })
  fireEvent.click(await screen.findByText('Ship'))
  await waitFor(() => expect(childRows()).toHaveLength(1))

  const usage = { inputTokens: 2_000, cacheReadTokens: 0, outputTokens: 500, costUsd: 0.05, turns: 1 }
  fake.routes['/v1/workflow-runs/parent'] = { ...parentDetail({ usage }, { usage }), usage }
  fake.emit('workflows:step-changed', { runId: 'grandchild', rootRunId: 'parent', stepId: 'deep', status: 'done' })

  await waitFor(() => expect(document.querySelector('.workflows-footer-usage')?.textContent).toBe('$0.05 · 1 turn · 2k in, 500 out'))
})

const sweep = run('sweep', 'Sweep')
const fixChild = (runId: string, key: string, extra: Partial<WorkflowChildRun> = {}) =>
  childRun(runId, `Fix ${key.toUpperCase()}`, { stepId: 'each', key, ...extra })
const sweepDetail = (summary: Partial<WorkflowRun>, eachStep: Partial<WorkflowStep>, children: WorkflowChildRun[]) =>
  detail({ ...sweep, ...summary }, [step('sweep', 'each', { kind: 'for-each', name: 'Fix each', ...eachStep })], { children })
const rowMeta = () => document.querySelector('[aria-label="Workflow steps"] .workflows-status')

test('a For-each lists its children by title, and its row counts how many are done', async () => {
  const fake = mount({
    '/v1/worktrees/w1/workflow-runs': [sweep],
    '/v1/workflow-runs/sweep': sweepDetail({}, { status: 'waiting-children' }, [
      fixChild('a', 'a', { status: 'done' }), fixChild('b', 'b'), fixChild('c', 'c'),
    ]),
  })
  await waitFor(() => expect(stepName()).toBe('Fix each'))
  expect(document.querySelector('.workflows-step-kind')!.textContent).toBe('For each')
  expect(rowMeta()!.textContent).toBe('1 of 3 done')
  expect(rowMeta()!.getAttribute('title')).toBe('Waiting on child runs')
  expect(childRows().map((row) => [row.querySelector('.workflows-child-name')!.textContent, row.querySelector('.workflows-child-name')!.getAttribute('title')])).toEqual([
    ['Fix A', 'a'], ['Fix B', 'b'], ['Fix C', 'c'],
  ])
  expect(children().querySelector('.workflows-children-head')!.textContent).toBe('Child runs · 1 of 3 done')

  fake.routes['/v1/workflow-runs/sweep'] = sweepDetail(
    { status: 'completed-with-failures', error: "Step 'Fix each': 1 of 3 child runs didn’t finish." },
    { status: 'completed-with-failures', error: '1 of 3 child runs didn’t finish.' },
    [fixChild('a', 'a', { status: 'done' }), fixChild('b', 'b', { status: 'failed', error: 'b is broken' }), fixChild('c', 'c', { status: 'done' })],
  )
  fake.routes['/v1/worktrees/w1/workflow-runs'] = [{ ...sweep, status: 'completed-with-failures' }]
  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'sweep', rootRunId: 'sweep', status: 'completed-with-failures' })

  await waitFor(() => expect(rowMeta()!.textContent).toBe('2 of 3 done'))
  expect(document.querySelector('[aria-label="Workflow steps"] .g-status-dot')!.getAttribute('data-tone')).toBe('warn')
  expect(document.querySelector('.workflows-step-meta')!.textContent).toMatch(/^Finished with failures/)
  const alert = document.querySelector('.workflows-step-alert .g-alert')!
  expect(alert.getAttribute('data-tone')).toBe('warn')
  expect(alert.textContent).toBe('This step finished with failures1 of 3 child runs didn’t finish.')
  expect(screen.getByText('Retry')).toBeTruthy()
  expect(document.querySelector('.workflows-footer')!.textContent).toMatch(/^Finished with failures/)
  expect(document.querySelector('.workflows-footer .g-status-dot')!.getAttribute('data-tone')).toBe('warn')
  expect(document.querySelector('[aria-label="Workflow runs"] .g-status-dot')!.getAttribute('data-tone')).toBe('warn')
})

test('retrying a For-each that finished with failures asks for that step', async () => {
  const fake = mount({
    '/v1/worktrees/w1/workflow-runs': [{ ...sweep, status: 'completed-with-failures' }],
    '/v1/workflow-runs/sweep': sweepDetail({ status: 'completed-with-failures' }, { status: 'completed-with-failures', error: '1 of 1 child runs didn’t finish.' }, [
      fixChild('a', 'a', { status: 'failed' }),
    ]),
    'POST /v1/workflow-runs/sweep/retry': { ok: true },
  })
  await waitFor(() => expect(stepName()).toBe('Fix each'))

  fireEvent.click(screen.getByText('Retry'))

  await waitFor(() => expect(fake.calls.some((call) => call.method === 'POST' && call.path === '/v1/workflow-runs/sweep/retry')).toBe(true))
  expect(fake.calls.find((call) => call.path === '/v1/workflow-runs/sweep/retry')!.body).toEqual({ stepId: 'each' })
})
