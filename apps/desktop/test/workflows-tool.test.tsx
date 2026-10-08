import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord } from '@gouda/plugin-agents/contract/events.ts'
import type { WorkflowCatalog, WorkflowRun, WorkflowRunDetail, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { BUILTIN_STEP_DESCRIPTIONS } from '@gouda/plugin-workflows/step-fields.ts'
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
const nothing = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }
const run = (id: string, name: string, extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id, worktreeId: 'w1', workflowId: `repo:${id}`, name, status: 'done', posture: 'gated', error: null, usage: nothing, createdAt: started, updatedAt: started + 72_000, ...extra,
})
const step = (stepId: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: `row-${stepId}`, runId: 'r2', idx: 0, stepId, name: `Step ${stepId}`, kind: 'terminal:command', status: 'pending', inputs: null, result: null,
  structured: null, sessionId: null, iteration: 0, error: null, usage: nothing, createdAt: started, updatedAt: started, ...extra,
})
const detail = (summary: WorkflowRun, steps: WorkflowStep[]): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: [] }, inputs: {}, outputs: null, deadlineAt: null, parent: null, children: [], worktrees: [], steps,
})
const catalog: WorkflowCatalog = {
  kinds: [
    { id: 'terminal:command', pluginId: 'terminal', describe: { label: 'Run a command', description: '', icon: 'terminal', body: 'command', fields: [], output: { description: '' } } },
    { id: 'database:query', pluginId: 'database', describe: { label: 'Run a query', description: '', icon: 'database', body: 'query', fields: [], output: { description: '' } } },
    { id: 'database:generate', pluginId: 'database', describe: { label: 'Generate and run a query', description: '', icon: 'database', body: 'query', fields: [], output: { description: '' } } },
    { id: 'if', pluginId: null, describe: BUILTIN_STEP_DESCRIPTIONS.if! },
  ],
}

function mount(routes: Record<string, unknown>, tool = 'workflows') {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool, worktreeByProject: { p1: 'w1' } }))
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

  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'r1', rootRunId: 'r1', status: 'running' })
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
  fake.emit('workflows:step-changed', { runId: 'r2', rootRunId: 'r2', stepId: 'test', status: 'done' })
  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'r2', rootRunId: 'r2', status: 'done' })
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

test('an if step shows what it compared and the branch it took, true or otherwise', async () => {
  const def = {
    formatVersion: 1 as const, name: 'Release',
    steps: [
      { id: 'check', name: 'Step check', kind: 'if', branches: { true: 'ship', otherwise: 'hold' } },
      { id: 'ship', name: 'Step ship', kind: 'agent', after: ['check'] },
      { id: 'hold', name: 'Step hold', kind: 'agent', after: ['check'] },
    ],
  }
  const checked = (matched: boolean, failed: number) => step('check', {
    kind: 'if', status: 'done',
    structured: {
      matched, verdict: matched ? 'true' : 'otherwise',
      checks: [
        { op: 'eq', left: { from: 'tests/failed', value: failed }, right: { from: null, value: 0 }, matched },
        ...(matched ? [{ op: 'present', left: { from: 'inputs.target', value: 'main' }, matched: true }] : []),
      ],
    },
  })
  const done = run('r2', 'Release')
  const fake = mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [done],
    '/v1/workflow-runs/r2': { ...detail(done, [checked(true, 0), step('ship', { idx: 1, kind: 'agent', status: 'done' }), step('hold', { idx: 2, kind: 'agent', status: 'skipped' })]), def },
  })
  await waitFor(() => expect(names('Workflow steps')).toEqual(['Step check', 'Step ship', 'Step hold']))
  fireEvent.click(list('Workflow steps')[0]!)
  const comparisons = await screen.findByLabelText('Comparisons')
  const rows = () => [...comparisons.querySelectorAll('.workflows-check')].map((row) => row.textContent)
  expect(rows()).toEqual(['tests/failed (0)equals0Yes', 'inputs.target ("main")is presentYes'])
  expect(document.querySelector('.workflows-step-kind')!.textContent).toBe('If / otherwise')
  expect(document.querySelector('.workflows-condition-outcome')!.textContent).toBe('True, so it took Step ship and skipped Step hold.')

  fake.routes['/v1/workflow-runs/r2'] = { ...detail(done, [checked(false, 2), step('ship', { idx: 1, kind: 'agent', status: 'skipped' }), step('hold', { idx: 2, kind: 'agent', status: 'done' })]), def }
  fake.emit('workflows:step-changed', { runId: 'r2', rootRunId: 'r2', stepId: 'check', status: 'done' })
  await waitFor(() => expect(document.querySelector('.workflows-condition-outcome')!.textContent).toBe('Not true, so it took Step hold and skipped Step ship.'))
  expect([...document.querySelectorAll('.workflows-check')].map((row) => row.textContent)).toEqual(['tests/failed (2)equals0No'])
})

test('a finished run lists its named outputs, text as it is and anything else as JSON', async () => {
  const live = run('r2', 'Triage', { status: 'running' })
  const fake = mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [live],
    '/v1/workflow-runs/r2': detail(live, [step('judge', { status: 'running' })]),
  })
  await waitFor(() => expect(names('Workflow steps')).toEqual(['Step judge']))
  expect(screen.queryByLabelText('Run outputs')).toBeNull()

  const done = { ...live, status: 'done' as const }
  fake.routes['/v1/workflow-runs/r2'] = { ...detail(done, [step('judge', { status: 'done' })]), outputs: { verdict: 'ship', files: ['a.ts'] } }
  fake.routes['/v1/worktrees/w1/workflow-runs'] = [done]
  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'r2', rootRunId: 'r2', status: 'done' })

  const outputs = await screen.findByLabelText('Run outputs')
  const rows = [...outputs.querySelectorAll('.workflows-output')].map((row) => [
    row.querySelector('.workflows-output-name')!.textContent, row.querySelector('.workflows-output-value')!.textContent,
  ])
  expect(rows).toEqual([['verdict', 'ship'], ['files', '[\n  "a.ts"\n]']])
})

test('a run’s steps list in graph order, with a join indented and saying what it waits on', async () => {
  const done = run('r2', 'Release')
  const def = {
    formatVersion: 1 as const, name: 'Release', steps: [
      { id: 'build', name: 'Step build', after: [] },
      { id: 'lint', name: 'Step lint', after: [] },
      { id: 'package', name: 'Step package', after: ['build'] },
      { id: 'ship', name: 'Step ship', after: ['package', 'lint'] },
    ],
  }
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [done],
    '/v1/workflow-runs/r2': {
      ...detail(done, ['build', 'lint', 'package', 'ship'].map((id, idx) => step(id, { idx, status: 'done' }))),
      def,
    },
  })
  await waitFor(() => expect(names('Workflow steps')).toEqual(['Step build', 'Step package', 'Step lint', 'Step ship']))
  const ship = list('Workflow steps')[3]!
  expect(ship.title).toBe('Waits on Step package, Step lint')
  expect(ship.querySelector('.workflows-join')!.textContent).toBe('⇐ 2')
  expect(ship.style.getPropertyValue('--depth')).toBe('1')
  expect(list('Workflow steps')[1]!.style.getPropertyValue('--depth')).toBe('0')
  expect(list('Workflow steps')[1]!.title).toBe('Run a command')
})

test('a run stopped at a limit says so, on the step that hit it and in the footer', async () => {
  const stopped = run('r2', 'Slow', { status: 'safety-rail', error: "Step 'Step test': Wall-time budget exhausted after 50ms." })
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [stopped],
    '/v1/workflow-runs/r2': detail(stopped, [
      step('test', { status: 'safety-rail', error: 'Wall-time budget exhausted after 50ms.' }),
      step('deploy', { idx: 1 }),
    ]),
  })
  await waitFor(() => expect(metas('Workflow steps')[0]).toMatch(/^Stopped at a limit/))
  expect(document.querySelector('.workflows-step-name')!.textContent).toBe('Step test')
  expect(screen.getByText('This step stopped at a limit')).toBeTruthy()
  expect(screen.getByText('Wall-time budget exhausted after 50ms.')).toBeTruthy()
  expect(document.querySelector('.workflows-footer')!.textContent).toMatch(/^Stopped at a limit/)
})

test('the step detail and the run footer say what Claude spent, and steps that asked nothing say nothing', async () => {
  const spent = run('r2', 'Ship it', { usage: { inputTokens: 12_400, cacheReadTokens: 40_200, outputTokens: 3_100, costUsd: 0.4215, turns: 3 } })
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [spent],
    '/v1/workflow-runs/r2': detail(spent, [
      step('lint', { status: 'done' }),
      step('plan', { idx: 1, kind: 'agent', status: 'done', usage: { inputTokens: 980, cacheReadTokens: 0, outputTokens: 1_250_000, costUsd: 0.3, turns: 1 } }),
    ]),
  })
  await waitFor(() => expect(document.querySelector('.workflows-step-name')?.textContent).toBe('Step plan'))
  expect(document.querySelector('.workflows-step-usage')!.textContent).toBe('$0.30 · 1 turn · 980 in, 1.3M out')
  expect(document.querySelector('.workflows-footer-usage')!.textContent).toBe('$0.42 · 3 turns · 12k in, 3k out')
  expect(document.querySelector('.workflows-footer-usage')!.getAttribute('title')).toBe('$0.42 · 3 turns · 12k in, 3k out · 40k cache reads')
  expect(document.querySelector('.workflows-step-usage')!.getAttribute('title')).toBe('$0.30 · 1 turn · 980 in, 1.3M out · 0 cache reads')

  fireEvent.click(list('Workflow steps')[0]!)
  await waitFor(() => expect(document.querySelector('.workflows-step-name')!.textContent).toBe('Step lint'))
  expect(document.querySelector('.workflows-step-usage')).toBeNull()
})

test('a usage line says what it spent of each limit the run or step has', async () => {
  const spent = run('r2', 'Ship it', { usage: { inputTokens: 12_400, cacheReadTokens: 40_200, outputTokens: 3_100, costUsd: 0.4215, turns: 3 } })
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [spent],
    '/v1/workflow-runs/r2': {
      ...detail(spent, [step('plan', { kind: 'agent', status: 'done', usage: { inputTokens: 980, cacheReadTokens: 0, outputTokens: 1_250_000, costUsd: 0.3, turns: 1 } })]),
      def: {
        formatVersion: 1, name: 'Ship it', budget: { maxCostUsd: 1, maxTurns: 10 },
        steps: [{ id: 'plan', name: 'Step plan', kind: 'agent', budget: { maxInputTokens: 50_000, maxOutputTokens: 2_000_000 } }],
      },
    },
  })
  await waitFor(() => expect(document.querySelector('.workflows-step-usage')?.textContent).toBe('$0.30 · 1 turn · 980 of 50k in, 1.3M of 2M out'))
  expect(document.querySelector('.workflows-footer-usage')!.textContent).toBe('$0.42 of $1.00 · 3 of 10 turns · 12k in, 3k out')
  expect(document.querySelector('.workflows-footer-usage')!.getAttribute('title')).toBe('$0.42 of $1.00 · 3 of 10 turns · 12k in, 3k out · 40k cache reads')
})

test('a retried step’s usage line says what this attempt spent of its own limit, and the footer what the run has in all', async () => {
  const total = { inputTokens: 3_000, cacheReadTokens: 0, outputTokens: 900, costUsd: 0.6, turns: 3 }
  const spent = run('r2', 'Ship it', { usage: total })
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [spent],
    '/v1/workflow-runs/r2': {
      ...detail(spent, [step('plan', {
        kind: 'agent', status: 'done', usage: total, attemptUsage: { inputTokens: 1_000, cacheReadTokens: 0, outputTokens: 300, costUsd: 0.2, turns: 1 },
      })]),
      def: { formatVersion: 1, name: 'Ship it', steps: [{ id: 'plan', name: 'Step plan', kind: 'agent', budget: { maxTurns: 2 } }] },
    },
  })
  await waitFor(() => expect(document.querySelector('.workflows-step-usage')?.textContent).toBe('$0.20 · 1 of 2 turns · 1k in, 300 out'))
  expect(document.querySelector('.workflows-footer-usage')!.textContent).toBe('$0.60 · 3 turns · 3k in, 900 out')
})

test('the run footer’s spend keeps up with the steps as they finish', async () => {
  const live = run('r2', 'Ship it', { status: 'running' })
  const fake = mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [live],
    '/v1/workflow-runs/r2': detail(live, [step('plan', { kind: 'agent', status: 'running' })]),
  })
  await waitFor(() => expect(document.querySelector('.workflows-step-name')?.textContent).toBe('Step plan'))
  expect(document.querySelector('.workflows-footer-usage')).toBeNull()

  const usage = { inputTokens: 2_000, cacheReadTokens: 0, outputTokens: 500, costUsd: 0.05, turns: 1 }
  fake.routes['/v1/workflow-runs/r2'] = detail({ ...live, usage }, [step('plan', { kind: 'agent', status: 'done', usage })])
  fake.emit('workflows:step-changed', { runId: 'r2', rootRunId: 'r2', stepId: 'plan', status: 'done' })

  await waitFor(() => expect(document.querySelector('.workflows-footer-usage')?.textContent).toBe('$0.05 · 1 turn · 2k in, 500 out'))
})

test('a burst of step changes rereads the run once', async () => {
  const live = run('r2', 'Ship it', { status: 'running' })
  const fake = mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [live],
    '/v1/workflow-runs/r2': detail(live, [step('plan', { kind: 'agent', status: 'running' })]),
  })
  await waitFor(() => expect(document.querySelector('.workflows-step-name')?.textContent).toBe('Step plan'))
  const reads = () => fake.calls.filter((call) => call.path === '/v1/workflow-runs/r2').length
  const before = reads()

  for (const status of ['done', 'running', 'done', 'running', 'done'] as const) fake.emit('workflows:step-changed', { runId: 'r2', rootRunId: 'r2', stepId: 'plan', status })

  await waitFor(() => expect(reads()).toBe(before + 1))
  await new Promise((resolve) => setTimeout(resolve, 250))
  expect(reads()).toBe(before + 1)
})

const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id, worktreeId: 'w1', title: `session ${id}`, harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: started, closedAt: null, ...extra,
})
const said = (sessionId: string, seq: number, text: string): AgentEventRecord => ({ sessionId, seq, event: { type: 'assistant_message', text }, at: started })

test('an agent step shows its Claude session live, and opens it in the Agent tool', async () => {
  const live = run('r2', 'Ship it', { status: 'running' })
  const fake = mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [live],
    '/v1/workflow-runs/r2': detail(live, [step('plan', { kind: 'agent', status: 'running' })]),
    '/v1/sessions': [
      session('s1', { title: 'Plan · Ship it', state: 'running', order: 0, origin: { kind: 'workflow', runId: 'r2', stepId: 'plan' } }),
      session('mine', { order: 1 }),
    ],
    '/v1/sessions/s1/events': [{ sessionId: 's1', seq: 1, event: { type: 'user_message', text: 'Plan the release' }, at: started }, said('s1', 2, 'Reading the changelog.')],
    '/v1/sessions/s1/commands': [],
    '/v1/sessions/mine/commands': [],
    '/v1/sessions/mine/events': [],
  })
  const body = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.workflows-agent')
    expect(found).toBeTruthy()
    return found!
  })
  expect(within(body).getByText('Plan · Ship it')).toBeTruthy()
  await waitFor(() => expect(within(body).getByText('Reading the changelog.')).toBeTruthy())
  expect(within(body).getByText('Plan the release')).toBeTruthy()

  fake.emit('agents:event', said('s1', 3, 'The plan is ready.'))
  await waitFor(() => expect(within(body).getByText('The plan is ready.')).toBeTruthy())

  fireEvent.click(within(body).getByText('Open in Agent'))
  await waitFor(() => expect(document.querySelector('.tool[title="Agent"]')!.hasAttribute('data-active')).toBe(true))
  const selected = document.querySelector('.tabstrip .tab[aria-selected="true"]')!
  expect(selected.querySelector('.tab-name')!.textContent).toBe('Plan · Ship it')
})

test('an agent step whose turn waits on a permission reads Needs you, and the transcript answers it', async () => {
  const live = run('r2', 'Ship it', { status: 'running' })
  const fake = mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [live],
    '/v1/workflow-runs/r2': detail(live, [step('plan', { kind: 'agent', status: 'running', createdAt: Date.now() - 2_000 })]),
    '/v1/sessions': [session('s1', { title: 'Plan · Ship it', state: 'needs_input', origin: { kind: 'workflow', runId: 'r2', stepId: 'plan' } })],
    '/v1/sessions/s1/events': [{
      sessionId: 's1', seq: 1, at: started,
      event: { type: 'request', requestId: 'perm-1', kind: 'permission', title: 'Run rm -rf build', options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }, { id: 'reject', label: 'Reject', kind: 'reject_once' }] },
    }],
    '/v1/sessions/s1/commands': [],
    'POST /v1/sessions/s1/requests/perm-1': { ok: true },
  })
  await waitFor(() => expect(metas('Workflow steps')[0]).toMatch(/^Needs you/))
  expect(document.querySelector('.workflows-step-meta')!.textContent).toMatch(/^Needs you · /)
  expect(screen.getByRole('button', { name: 'Stop step' })).toBeTruthy()

  const body = document.querySelector<HTMLElement>('.workflows-agent')!
  fireEvent.click(await within(body).findByRole('button', { name: /Allow/ }))
  await waitFor(() => expect(fake.calls.filter((call) => call.path === '/v1/sessions/s1/requests/perm-1').map((call) => call.body)).toEqual([{ optionId: 'allow' }]))
})

test('a decision’s untaken branch reads Skipped, and the decision shows the session that chose', async () => {
  const done = run('r2', 'Triage')
  const def = {
    formatVersion: 1 as const, name: 'Triage', steps: [
      { id: 'route', name: 'Step route', kind: 'decide', after: [], branches: { ship: 'ship', fix: 'fix' } },
      { id: 'ship', name: 'Step ship', after: ['route'] },
      { id: 'fix', name: 'Step fix', after: ['route'] },
    ],
  }
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [done],
    '/v1/workflow-runs/r2': {
      ...detail(done, [
        step('route', { kind: 'decide', status: 'done', sessionId: 's1', structured: { verdict: 'fix' }, updatedAt: started + 9_000 }),
        step('ship', { idx: 1, kind: 'agent', status: 'skipped' }),
        step('fix', { idx: 2, kind: 'agent', status: 'done', updatedAt: started + 30_000 }),
      ]),
      def,
    },
    '/v1/sessions': [session('s1', { title: 'Step route · Triage', origin: { kind: 'workflow', runId: 'r2', stepId: 'route' } })],
    '/v1/sessions/s1/events': [said('s1', 1, 'Fix it first.')],
    '/v1/sessions/s1/commands': [],
  })
  await waitFor(() => expect(names('Workflow steps')).toEqual(['Step route', 'Step ship', 'Step fix']))
  expect(metas('Workflow steps')).toEqual(['9s', 'Skipped', '30s'])
  expect(list('Workflow steps')[0]!.title).toBe('Ask AI to decide')

  fireEvent.click(list('Workflow steps')[0]!)
  const body = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.workflows-agent')
    expect(found).toBeTruthy()
    return found!
  })
  expect(within(body).getByText('Step route · Triage')).toBeTruthy()
  await waitFor(() => expect(within(body).getByText('Fix it first.')).toBeTruthy())
})

test('a ci-loop step shows the Claude session its fixes run in', async () => {
  const live = run('r2', 'Ship it', { status: 'running' })
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [live],
    '/v1/workflow-runs/r2': detail(live, [step('fix', { kind: 'ci-loop', status: 'running', iteration: 2, sessionId: 's1' })]),
    '/v1/sessions': [session('s1', { title: 'Fix the checks · Ship it', state: 'running', origin: { kind: 'workflow', runId: 'r2', stepId: 'fix' } })],
    '/v1/sessions/s1/events': [said('s1', 1, 'Fixing the failing test.')],
    '/v1/sessions/s1/commands': [],
  })
  const body = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.workflows-agent')
    expect(found).toBeTruthy()
    return found!
  })
  expect(within(body).getByText('Fix the checks · Ship it')).toBeTruthy()
  await waitFor(() => expect(within(body).getByText('Fixing the failing test.')).toBeTruthy())
})

test('a workflow session’s tab is badged, and the badge opens the run it belongs to', async () => {
  const newer = run('r2', 'Nightly', { createdAt: Date.now() - 10_000 })
  const older = run('r1', 'Ship it')
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [newer, older],
    '/v1/workflow-runs/r1': detail(older, [step('plan', { runId: 'r1', kind: 'agent', status: 'done', sessionId: 's1', result: 'Shipped.' })]),
    '/v1/workflow-runs/r2': detail(newer, []),
    '/v1/sessions': [
      session('mine', { order: 0 }),
      session('s1', { title: 'Plan · Ship it', order: 1, origin: { kind: 'workflow', runId: 'r1', stepId: 'plan' } }),
    ],
    '/v1/sessions/s1/events': [],
    '/v1/sessions/s1/commands': [],
    '/v1/sessions/mine/commands': [],
    '/v1/sessions/mine/events': [],
  }, 'agent')
  await waitFor(() => expect(document.querySelectorAll('.tabstrip .tab')).toHaveLength(2))
  const [mine, workflow] = [...document.querySelectorAll<HTMLElement>('.tabstrip .tab')]
  expect(mine!.querySelector('.tab-badge')).toBeNull()
  expect(workflow!.querySelector('.tab-badge')!.textContent!.trim()).toBe('Workflow')

  fireEvent.click(workflow!.querySelector('.tab-badge')!)
  await waitFor(() => expect(tool()?.hasAttribute('data-active')).toBe(true))
  await waitFor(() => expect(list('Workflow runs')[1]!.hasAttribute('data-selected')).toBe(true))
  await waitFor(() => expect(names('Workflow steps')).toEqual(['Step plan']))
  expect(document.querySelector('.tabstrip .tab[aria-selected="true"]')).toBeNull()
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

test('a triggered run says what started it in its row and its footer', async () => {
  const triggered = run('r2', 'Review', {
    status: 'running', createdAt: Date.now() - 20_000,
    trigger: { triggerId: 'review', on: 'pr-opened', cause: 'PR #8 opened', event: { pr: { number: 8 } } },
  })
  mount({
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [triggered, run('r1', 'Build')],
    '/v1/workflow-runs/r2': detail(triggered, [step('look', { status: 'running' })]),
  })
  await waitFor(() => expect(metas('Workflow runs')).toEqual(['PR #8 openednow', '1m ago']))
  expect(list('Workflow runs')[0]!.querySelector('.workflows-cause')!.getAttribute('title')).toBe('Started by a trigger')
  await waitFor(() => expect(document.querySelector('[aria-label="Run status"]')!.textContent).toContain('Triggered: PR #8 opened'))
})
