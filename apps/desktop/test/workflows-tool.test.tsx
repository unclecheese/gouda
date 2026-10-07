import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowCatalog, WorkflowRun, WorkflowRunDetail, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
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
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const started = Date.now() - 95_000
const run = (id: string, name: string, extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id, worktreeId: 'w1', workflowId: `repo:${id}`, name, status: 'done', posture: 'gated', error: null, createdAt: started, updatedAt: started + 72_000, ...extra,
})
const step = (stepId: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: `row-${stepId}`, runId: 'r2', idx: 0, stepId, name: `Step ${stepId}`, kind: 'terminal:command', status: 'pending', inputs: null, result: null,
  structured: null, sessionId: null, iteration: 0, error: null, createdAt: started, updatedAt: started, ...extra,
})
const detail = (summary: WorkflowRun, steps: WorkflowStep[]): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: [] }, inputs: {}, deadlineAt: null, steps,
})
const catalog: WorkflowCatalog = {
  kinds: [{ id: 'terminal:command', pluginId: 'terminal', describe: { label: 'Run a command', description: '', icon: 'terminal', fields: [], output: { description: '' } } }],
}

function mount(routes: Record<string, unknown>) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'workflows', worktreeByProject: { p1: 'w1' } }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 }, '/v1/workflows/catalog': catalog,
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const tool = () => document.querySelector<HTMLButtonElement>('.tool[title="Workflows"]')
const list = (label: string) => [...document.querySelectorAll<HTMLElement>(`[aria-label="${label}"] .workflows-row`)]
const names = (label: string) => list(label).map((row) => row.querySelector('.workflows-row-name')!.textContent)
const metas = (label: string) => list(label).map((row) => row.querySelector('.workflows-row-meta')!.textContent)

test('the tool stays hidden until the worktree has a run', async () => {
  const fake = mount({ '/v1/workflow-runs/worktrees': [], '/v1/worktrees/w1/workflow-runs': [run('r1', 'Build')], '/v1/workflow-runs/r1': detail(run('r1', 'Build'), []) })
  await screen.findByTitle('Agent')
  expect(tool()).toBeNull()
  expect(document.querySelector('.tool[title="Agent"]')!.hasAttribute('data-active')).toBe(true)

  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'r1', status: 'running' })
  await waitFor(() => expect(tool()?.hasAttribute('data-active')).toBe(true))
})

test('runs list newest first, with the selected run’s steps and their status words', async () => {
  const latest = run('r2', 'Ship it', { status: 'failed', createdAt: Date.now() - 20_000, updatedAt: Date.now() - 5_000 })
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [latest, run('r1', 'Build')],
    '/v1/workflow-runs/r2': detail(latest, [
      step('build', { idx: 0, status: 'done', createdAt: started, updatedAt: started + 48_000 }),
      step('test', { idx: 1, status: 'failed', error: 'The command exited 1: 2 failing', createdAt: started, updatedAt: started + 72_000 }),
      step('deploy', { idx: 2 }),
    ]),
    '/v1/workflow-runs/r1': detail(run('r1', 'Build'), [step('build', { status: 'done' })]),
  })
  await waitFor(() => expect(names('Workflow runs')).toEqual(['Ship it', 'Build']))
  expect(metas('Workflow runs')).toEqual(['now', '1m ago'])
  await waitFor(() => expect(names('Workflow steps')).toEqual(['Step build', 'Step test', 'Step deploy']))
  expect(metas('Workflow steps')).toEqual(['48s', 'Failed1m12s', 'Not started'])
  expect(list('Workflow steps')[0]!.title).toBe('Run a command')

  // The failed step is the one shown first, with why it stopped.
  expect(document.querySelector('.workflows-step-name')!.textContent).toBe('Step test')
  expect(screen.getByText('This step failed')).toBeTruthy()
  expect(screen.getByText('The command exited 1: 2 failing')).toBeTruthy()
  expect(document.querySelector('.workflows-footer')!.textContent).toBe('Failed15s')

  fireEvent.click(list('Workflow runs')[1]!)
  await waitFor(() => expect(names('Workflow steps')).toEqual(['Step build']))
  expect(document.querySelector('.workflows-footer')!.textContent).toBe('Done1m12s')
})

test('a command step streams its output while it runs, then shows the exit code and the whole output', async () => {
  const live = run('r2', 'Test', { status: 'running', createdAt: Date.now() - 3_000 })
  const fake = mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [live],
    '/v1/workflow-runs/r2': detail(live, [step('test', { status: 'running', createdAt: Date.now() - 2_000 })]),
  })
  await waitFor(() => expect(document.querySelector('.workflows-step-name')?.textContent).toBe('Step test'))
  expect(document.querySelector('.workflows-step-meta')!.textContent).toMatch(/^Running · \ds$/)
  expect(document.querySelector('.workflows-step-kind')!.textContent).toBe('Run a command')

  fake.emit('workflows:step-event', { runId: 'r2', stepId: 'test', event: { type: 'stdout', text: 'running 3 tests\n' } })
  fake.emit('workflows:step-event', { runId: 'r2', stepId: 'test', event: { type: 'stderr', text: 'warning: slow\n' } })
  fake.emit('workflows:step-event', { runId: 'other', stepId: 'test', event: { type: 'stdout', text: 'not mine\n' } })
  fake.emit('workflows:step-event', { runId: 'r2', stepId: 'test', event: { type: 'progress', text: 'not output' } })
  const log = await screen.findByLabelText('Command output')
  expect(log.textContent).toBe('running 3 tests\nwarning: slow\n')

  fake.routes['/v1/workflow-runs/r2'] = detail({ ...live, status: 'done' }, [step('test', {
    status: 'done', result: { durationMs: 4_000 }, structured: { exitCode: 0, stdout: 'running 3 tests\nok\n', stderr: 'warning: slow\n', truncated: false },
  })])
  fake.routes['/v1/worktrees/w1/workflow-runs'] = [{ ...live, status: 'done' }]
  fake.emit('workflows:step-changed', { runId: 'r2', stepId: 'test', status: 'done' })
  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'r2', status: 'done' })
  await waitFor(() => expect(screen.getByText('Exit code')).toBeTruthy())
  const facts = document.querySelector('.workflows-command .g-facts')!
  expect(within(facts as HTMLElement).getByText('0')).toBeTruthy()
  expect(within(facts as HTMLElement).getByText('4s')).toBeTruthy()
  expect(screen.getByLabelText('Command output').textContent).toBe('running 3 tests\nok\n\nwarning: slow\n')
  await waitFor(() => expect(document.querySelector('.workflows-footer')!.textContent).toMatch(/^Done/))
})

test('choosing a step shows its detail, and a step that has no body of its own shows its output', async () => {
  const done = run('r2', 'Mixed')
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [done],
    '/v1/workflow-runs/r2': detail(done, [
      step('lint', { status: 'done', structured: { exitCode: 0, stdout: 'clean', stderr: '', truncated: false } }),
      step('summary', { idx: 1, kind: 'test:other', status: 'done', result: { verdict: 'ship' } }),
    ]),
  })
  await waitFor(() => expect(names('Workflow steps')).toEqual(['Step lint', 'Step summary']))
  expect(document.querySelector('.workflows-step-name')!.textContent).toBe('Step summary')
  expect(document.querySelector('.workflows-code')!.textContent).toBe('{\n  "verdict": "ship"\n}')

  fireEvent.click(list('Workflow steps')[0]!)
  await waitFor(() => expect(document.querySelector('.workflows-step-name')!.textContent).toBe('Step lint'))
  expect(screen.getByLabelText('Command output').textContent).toBe('clean')
  expect(list('Workflow steps')[0]!.hasAttribute('data-selected')).toBe(true)
})

test('a query step shows the SQL it ran and its rows as a table', async () => {
  const done = run('r2', 'Report')
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [done],
    '/v1/workflow-runs/r2': detail(done, [step('orders', {
      kind: 'database:query',
      status: 'done',
      structured: { sql: 'SELECT id, email FROM orders', columns: ['id', 'email'], rows: [['1', 'a@x.io'], ['2', null]], rowCount: 2, truncated: false },
    })]),
  })
  const table = await screen.findByRole('table', { name: 'Query rows' })
  expect([...table.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['id', 'email'])
  expect([...table.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent))).toEqual([['1', 'a@x.io'], ['2', 'NULL']])
  expect(table.querySelector('td[data-null]')!.textContent).toBe('NULL')
  expect(screen.getByLabelText('SQL').textContent).toBe('SELECT id, email FROM orders')
  expect(document.querySelector('.workflows-query .g-facts')!.textContent).toBe('Rows2')
})

test('a capped query says the cap cut it, and a failed generate step still shows the SQL Claude wrote', async () => {
  const done = run('r2', 'Report', { status: 'failed' })
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [done],
    '/v1/workflow-runs/r2': detail(done, [
      step('capped', { kind: 'database:query', status: 'done', structured: { sql: 'SELECT id FROM orders', columns: ['id'], rows: [['1'], ['2']], rowCount: null, truncated: true } }),
      step('written', { idx: 1, kind: 'database:generate', status: 'failed', error: 'cannot execute DELETE in a read-only transaction', structured: { sql: 'DELETE FROM orders' } }),
    ]),
  })
  await waitFor(() => expect(document.querySelector('.workflows-step-name')?.textContent).toBe('Step written'))
  expect(screen.getByLabelText('SQL').textContent).toBe('DELETE FROM orders')
  expect(screen.queryByRole('table', { name: 'Query rows' })).toBeNull()

  fireEvent.click(list('Workflow steps')[0]!)
  await waitFor(() => expect(document.querySelector('.workflows-query .g-facts')?.textContent).toBe('RowsThe first 2; the cap cut the rest'))
  expect(screen.getAllByRole('row')).toHaveLength(3)
})
