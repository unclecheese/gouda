import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { LoadedWorkflow, WorkflowInput, WorkflowListing, WorkflowRun, WorkflowRunDetail, WorkflowScheduleHistory, WorkflowTriggers, WorkflowTriggerState } from '@gouda/plugin-workflows/contract.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetRuns()
})
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const workflow = (file: string, name: string, layer: 'repo' | 'user', steps = 1): LoadedWorkflow => ({
  id: `${layer}:${file}`, layer, file, formatVersion: 1, name,
  steps: Array.from({ length: steps }, (_, at) => ({ id: `s${at}`, name: `Step ${at}`, kind: 'agent' })),
})

function mount(routes: Record<string, unknown>, worktrees: Worktree[] = [worktree]) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': worktrees, '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [],
    '/v1/workflow-runs?limit=10': [], '/v1/workflow-runs/worktrees': [], '/v1/workflows/catalog': { kinds: [] },
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const openWorkflows = async () => {
  const button = (await screen.findAllByTitle('Flows')).find((el) => el.classList.contains('section-item'))!
  if (!button.hasAttribute('data-active')) fireEvent.click(button)
}
const rows = () => [...document.querySelectorAll('.workflows-row')] as HTMLElement[]

test('the section lists the worktree’s workflows with their step count and layer', async () => {
  const listing: WorkflowListing = {
    workflows: [workflow('review', 'Review a PR', 'repo', 3), workflow('tidy', 'Tidy up', 'user')],
    errors: [],
  }
  const fake = mount({ '/v1/worktrees/w1/workflows': listing })
  await openWorkflows()
  await waitFor(() => expect(rows()).toHaveLength(2))
  expect(fake.calls.some((call) => call.path === '/v1/worktrees/w1/workflows')).toBe(true)
  expect(screen.getByText('A workflow is a list of steps Gouda runs for you in a worktree.')).toBeTruthy()
  expect(rows().map((row) => row.querySelector('.workflows-row-name')!.textContent)).toEqual(['Review a PR', 'Tidy up'])
  expect(rows().map((row) => row.querySelector('.workflows-row-meta')!.textContent)).toEqual(['3 steps · repo', '1 step · personal'])
  expect(within(rows()[1]!).getByText('personal').getAttribute('title')).toBe('Saved on this computer')
})

test('a file that can’t be read is a row with the reason', async () => {
  mount({
    '/v1/worktrees/w1/workflows': {
      workflows: [workflow('ok', 'Fine', 'repo')],
      errors: [{ id: 'repo:loop', layer: 'repo', file: 'loop', message: "workflow 'loop' has a cycle: a → b → a" }],
    } satisfies WorkflowListing,
  })
  await openWorkflows()
  await waitFor(() => expect(rows()).toHaveLength(2))
  const broken = rows()[1]!
  expect(broken.hasAttribute('data-error')).toBe(true)
  expect(within(broken).getByText('loop')).toBeTruthy()
  expect(within(broken).getByText("Can't read")).toBeTruthy()
  expect(within(broken).getByText("workflow 'loop' has a cycle: a → b → a")).toBeTruthy()
  expect(within(broken).getByText('repo')).toBeTruthy()
})

test('with no workflows the section says so', async () => {
  mount({ '/v1/worktrees/w1/workflows': { workflows: [], errors: [] } satisfies WorkflowListing })
  await openWorkflows()
  expect(await screen.findByText('No workflows yet.')).toBeTruthy()
  expect(rows()).toHaveLength(0)
})

test('with no worktree selected it asks for a project', async () => {
  mount({}, [])
  await openWorkflows()
  expect(await screen.findByText('Choose a project to see its workflows.')).toBeTruthy()
})

test('a failed read shows the error, and Refresh reads again', async () => {
  const fake = mount({ '/v1/worktrees/w1/workflows': new Error('The service is unreachable.') })
  await openWorkflows()
  expect(await screen.findByText('The service is unreachable.')).toBeTruthy()
  fake.routes['/v1/worktrees/w1/workflows'] = { workflows: [workflow('tidy', 'Tidy up', 'user')], errors: [] } satisfies WorkflowListing
  fireEvent.click(screen.getByTitle('Refresh'))
  await waitFor(() => expect(rows()).toHaveLength(1))
  expect(screen.queryByText('The service is unreachable.')).toBeNull()
})

const run = (id: string, name: string, extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id, worktreeId: 'w1', workflowId: 'repo:review', name, status: 'done', posture: 'gated', error: null, usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }, createdAt: Date.now() - 120_000, updatedAt: Date.now() - 60_000, ...extra,
})
const detail = (summary: WorkflowRun): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: [] }, inputs: {}, outputs: null, deadlineAt: null, parent: null, children: [], worktrees: [], steps: [],
})
const feature: Worktree = { ...worktree, id: 'w2', name: 'feature', branch: 'feature', path: '/code/feature', isPrimary: false }

test('Run… starts the workflow on the selected worktree and opens its run in the Workflows tool', async () => {
  const started = run('r9', 'Review a PR', { status: 'running' })
  const fake = mount({
    '/v1/worktrees/w1/workflows': { workflows: [workflow('review', 'Review a PR', 'repo', 2)], errors: [] } satisfies WorkflowListing,
    'POST /v1/worktrees/w1/workflow-runs': detail(started),
    '/v1/worktrees/w1/workflow-runs': [started, run('r1', 'Older')],
    '/v1/workflow-runs/r9': detail(started),
    '/v1/workflow-runs/r1': detail(run('r1', 'Older')),
  })
  await openWorkflows()
  await waitFor(() => expect(rows()).toHaveLength(1))
  expect(document.querySelector('.tool[title="Workflows"]')).toBeNull()

  fireEvent.click(within(rows()[0]!).getByText('Run…'))
  const dialog = await screen.findByRole('dialog', { name: 'Run Review a PR' })
  expect(within(dialog).getByText('This workflow needs no inputs.')).toBeTruthy()
  fireEvent.click(within(dialog).getByText('Run'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/workflow-runs', body: { workflowId: 'repo:review' } }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(document.querySelector('.tool[title="Workflows"]')?.hasAttribute('data-active')).toBe(true))
  const selected = await waitFor(() => document.querySelector<HTMLElement>('[aria-label="Workflow runs"] [data-selected]')!)
  expect(selected.textContent).toContain('Review a PR')
})

test('a refused start shows why and stays on the section', async () => {
  mount({
    '/v1/worktrees/w1/workflows': { workflows: [workflow('review', 'Review a PR', 'repo')], errors: [] } satisfies WorkflowListing,
    'POST /v1/worktrees/w1/workflow-runs': new Error('That worktree is archived or still being created.'),
  })
  await openWorkflows()
  await waitFor(() => expect(rows()).toHaveLength(1))
  fireEvent.click(within(rows()[0]!).getByText('Run…'))
  fireEvent.click(within(await screen.findByRole('dialog')).getByText('Run'))
  const dialog = screen.getByRole('dialog', { name: 'Run Review a PR' })
  expect(await within(dialog).findByText('That worktree is archived or still being created.')).toBeTruthy()
  expect(screen.getByText('A workflow is a list of steps Gouda runs for you in a worktree.')).toBeTruthy()
  expect(document.querySelector('.tool[title="Workflows"]')).toBeNull()
})

const withInputs = (inputs: WorkflowInput[]): LoadedWorkflow => ({ ...workflow('fix', 'Fix a bug', 'repo'), inputs })

test('the start dialog draws a typed field per input, filled with its default, and sends typed values', async () => {
  const fake = mount({
    '/v1/worktrees/w1/workflows': {
      workflows: [withInputs([
        { name: 'issue', label: 'Issue', description: 'What is broken.', required: true },
        { name: 'tries', label: 'Tries', schema: { type: 'number' }, default: 2 },
        { name: 'env', label: 'Environment', schema: { type: 'string', enum: ['staging', 'production'] }, default: 'staging' },
        { name: 'dry', label: 'Dry run', schema: { type: 'boolean' } },
        { name: 'note', schema: { type: 'string' } },
      ])],
      errors: [],
    } satisfies WorkflowListing,
    'POST /v1/worktrees/w1/workflow-runs': detail(run('r9', 'Fix a bug', { status: 'running' })),
    '/v1/worktrees/w1/workflow-runs': [run('r9', 'Fix a bug', { status: 'running' })],
    '/v1/workflow-runs/r9': detail(run('r9', 'Fix a bug', { status: 'running' })),
  })
  await openWorkflows()
  await waitFor(() => expect(rows()).toHaveLength(1))
  fireEvent.click(within(rows()[0]!).getByText('Run…'))
  const dialog = await screen.findByRole('dialog', { name: 'Run Fix a bug' })

  expect([...dialog.querySelectorAll('.g-label, .g-check')].map((el) => el.textContent)).toEqual(['Issue *', 'Tries', 'Environment', 'Dry run', 'note'])
  expect(within(dialog).getByText('What is broken.')).toBeTruthy()
  expect(within(dialog).getByLabelText<HTMLInputElement>('Tries').value).toBe('2')
  const env = within(dialog).getByLabelText<HTMLSelectElement>('Environment')
  expect([...env.options].map((option) => option.textContent)).toEqual(['staging', 'production'])
  expect(env.selectedOptions[0]!.textContent).toBe('staging')

  fireEvent.input(within(dialog).getByLabelText('Issue'), { target: { value: 'It crashes' } })
  fireEvent.input(within(dialog).getByLabelText('Tries'), { target: { value: '5' } })
  fireEvent.change(env, { target: { value: '1' } })
  fireEvent.click(within(dialog).getByLabelText('Dry run'))
  fireEvent.click(within(dialog).getByText('Run'))

  await waitFor(() => expect(fake.calls).toContainEqual({
    method: 'POST',
    path: '/v1/worktrees/w1/workflow-runs',
    body: { workflowId: 'repo:fix', inputs: { issue: 'It crashes', tries: 5, env: 'production', dry: true } },
  }))
  await waitFor(() => expect(document.querySelector('.tool[title="Workflows"]')?.hasAttribute('data-active')).toBe(true))
})

test('the start dialog holds Run back until required inputs are filled and numbers parse', async () => {
  const fake = mount({
    '/v1/worktrees/w1/workflows': {
      workflows: [withInputs([
        { name: 'issue', label: 'Issue', required: true },
        { name: 'tries', label: 'Tries', schema: { type: 'number' } },
        { name: 'env', label: 'Environment', schema: { type: 'string', enum: ['staging', 'production'] }, required: true },
      ])],
      errors: [],
    } satisfies WorkflowListing,
  })
  await openWorkflows()
  await waitFor(() => expect(rows()).toHaveLength(1))
  fireEvent.click(within(rows()[0]!).getByText('Run…'))
  const dialog = await screen.findByRole('dialog', { name: 'Run Fix a bug' })
  const runButton = () => within(dialog).getByText('Run').closest('button')!
  expect(runButton().disabled).toBe(true)
  expect(within(dialog).queryByText('A value is required.')).toBeNull()

  const issue = within(dialog).getByLabelText('Issue')
  fireEvent.input(issue, { target: { value: 'x' } })
  fireEvent.input(issue, { target: { value: ' ' } })
  expect(within(dialog).getByText('A value is required.')).toBeTruthy()
  fireEvent.input(issue, { target: { value: 'It crashes' } })
  expect(within(dialog).queryByText('A value is required.')).toBeNull()

  const env = within(dialog).getByLabelText<HTMLSelectElement>('Environment')
  expect(env.selectedOptions[0]!.textContent).toBe('Choose…')
  fireEvent.change(env, { target: { value: '0' } })
  expect(runButton().disabled).toBe(false)

  fireEvent.input(within(dialog).getByLabelText('Tries'), { target: { value: 'three' } })
  expect(within(dialog).getByText('Enter a number.')).toBeTruthy()
  expect(runButton().disabled).toBe(true)
  fireEvent.input(within(dialog).getByLabelText('Tries'), { target: { value: '' } })
  expect(runButton().disabled).toBe(false)

  fireEvent.click(within(dialog).getByText('Cancel'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(fake.calls.some((call) => call.method === 'POST')).toBe(false)
})

test('recent runs across worktrees are listed, and one opens on its worktree', async () => {
  const elsewhere = run('r2', 'Ship it', { worktreeId: 'w2', status: 'failed', createdAt: Date.now() - 30_000 })
  const fake = mount({
    '/v1/worktrees/w1/workflows': { workflows: [], errors: [] } satisfies WorkflowListing,
    '/v1/workflow-runs?limit=10': [elsewhere, run('r1', 'Review a PR')],
    '/v1/workflow-runs/worktrees': ['w1', 'w2'],
    '/v1/worktrees/w2/workflows': { workflows: [], errors: [] } satisfies WorkflowListing,
    '/v1/worktrees/w2/workflow-runs': [elsewhere],
    '/v1/workflow-runs/r2': detail(elsewhere),
  }, [worktree, feature])
  await openWorkflows()
  const recent = await waitFor(() => {
    const list = [...document.querySelectorAll<HTMLElement>('[aria-label="Recent runs"] .workflows-row')]
    expect(list).toHaveLength(2)
    return list
  })
  expect(recent.map((row) => row.querySelector('.workflows-row-name')!.textContent)).toEqual(['Ship it', 'Review a PR'])
  expect(recent[0]!.querySelector('.workflows-row-meta')!.textContent).toBe('featureFailednow')
  expect(recent[1]!.querySelector('.workflows-row-meta')!.textContent).toBe('mainDone2m ago')

  fireEvent.click(recent[0]!)
  await waitFor(() => expect(document.querySelector('.tool[title="Workflows"]')?.hasAttribute('data-active')).toBe(true))
  expect(document.querySelector('.main-title')!.textContent).toBe('feature')
  await waitFor(() => expect(fake.calls.some((call) => call.path === '/v1/workflow-runs/r2')).toBe(true))
})

test('recent runs refresh when a run changes, and say so when they can’t load', async () => {
  const fake = mount({ '/v1/worktrees/w1/workflows': { workflows: [], errors: [] } satisfies WorkflowListing, '/v1/workflow-runs?limit=10': new Error('down') })
  await openWorkflows()
  expect(await screen.findByText("Couldn't load recent runs.")).toBeTruthy()
  fake.routes['/v1/workflow-runs?limit=10'] = [run('r1', 'Review a PR')]
  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'r1', rootRunId: 'r1', status: 'running' })
  await waitFor(() => expect(document.querySelectorAll('[aria-label="Recent runs"] .workflows-row')).toHaveLength(1))
})

const triggered = (workflowId: string, triggerId: string, extra: Partial<WorkflowTriggerState> = {}): WorkflowTriggerState => ({
  workflowId, triggerId, on: 'pr-opened', branches: [], enabled: false, problem: null, ...extra,
})

test('each workflow lists its triggers with a switch, and a switch turns one on for the project', async () => {
  const off: WorkflowTriggers = { paused: false, triggers: [triggered('repo:review', 'release', { branches: ['release/*', 'main'] }), triggered('repo:review', 'any')] }
  const fake = mount({
    '/v1/worktrees/w1/workflows': { workflows: [workflow('review', 'Review a PR', 'repo'), workflow('tidy', 'Tidy up', 'user')], errors: [] } satisfies WorkflowListing,
    '/v1/worktrees/w1/workflow-triggers': off,
    'POST /v1/worktrees/w1/workflow-triggers': { ...off, triggers: [{ ...off.triggers[0]!, enabled: true }, off.triggers[1]!] } satisfies WorkflowTriggers,
  })
  await openWorkflows()
  const switches = await waitFor(() => {
    const found = screen.getAllByRole<HTMLInputElement>('switch', { name: 'When my PR opens' })
    expect(found).toHaveLength(2)
    return found
  })
  expect(switches.map((input) => input.checked)).toEqual([false, false])
  const items = [...document.querySelectorAll('[aria-label="Workflows"] > li')].map((li) => li.className)
  expect(items).toEqual(['workflows-row', 'workflows-trigger', 'workflows-trigger', 'workflows-row'])
  expect(document.querySelector('.workflows-trigger-branches')!.textContent).toBe('on release/*, main')

  fireEvent.click(switches[0]!)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/workflow-triggers', body: { workflowId: 'repo:review', triggerId: 'release', enabled: true } }))
  await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>('switch', { name: 'When my PR opens' }).map((input) => input.checked)).toEqual([true, false]))
})

test('Pause triggers stops the whole project, and a trigger whose workflow can’t run says so', async () => {
  const state: WorkflowTriggers = { paused: false, triggers: [triggered('repo:review', 'review', { enabled: true, problem: "Step 'Look' cannot run. Workflow step 'agent' is not available." })] }
  const fake = mount({
    '/v1/worktrees/w1/workflows': { workflows: [workflow('review', 'Review a PR', 'repo')], errors: [] } satisfies WorkflowListing,
    '/v1/worktrees/w1/workflow-triggers': state,
    'POST /v1/worktrees/w1/workflow-triggers/pause': { ...state, paused: true } satisfies WorkflowTriggers,
  })
  await openWorkflows()
  const pause = await screen.findByRole<HTMLInputElement>('switch', { name: 'Pause triggers' })
  expect(pause.checked).toBe(false)
  const flag = document.querySelector('.workflows-trigger-problem')!
  expect(flag.textContent).toBe("Can't run")
  expect(flag.getAttribute('title')).toBe("Step 'Look' cannot run. Workflow step 'agent' is not available.")

  fireEvent.click(pause)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/workflow-triggers/pause', body: { paused: true } }))
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Pause triggers' }).checked).toBe(true))
})

test('a refused switch says why, and switches change when the project’s change elsewhere', async () => {
  const fake = mount({
    '/v1/worktrees/w1/workflows': { workflows: [workflow('review', 'Review a PR', 'repo')], errors: [] } satisfies WorkflowListing,
    '/v1/worktrees/w1/workflow-triggers': { paused: false, triggers: [triggered('repo:review', 'review')] } satisfies WorkflowTriggers,
    'POST /v1/worktrees/w1/workflow-triggers': new Error('Trigger not found.'),
  })
  await openWorkflows()
  fireEvent.click(await screen.findByRole('switch', { name: 'When my PR opens' }))
  expect(await screen.findByText('Trigger not found.')).toBeTruthy()

  fake.routes['/v1/worktrees/w1/workflow-triggers'] = { paused: false, triggers: [triggered('repo:review', 'review', { enabled: true })] } satisfies WorkflowTriggers
  const reads = () => fake.calls.filter((call) => call.path === '/v1/worktrees/w1/workflow-triggers' && call.method === 'GET').length
  const before = reads()
  fake.emit('workflows:triggers-changed', { projectId: 'p2' })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(reads()).toBe(before)
  fake.emit('workflows:triggers-changed', { projectId: 'p1' })
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('switch', { name: 'When my PR opens' }).checked).toBe(true))
})

test('without triggers there are no switches, and no Pause', async () => {
  mount({
    '/v1/worktrees/w1/workflows': { workflows: [workflow('review', 'Review a PR', 'repo')], errors: [] } satisfies WorkflowListing,
    '/v1/worktrees/w1/workflow-triggers': { paused: false, triggers: [] } satisfies WorkflowTriggers,
  })
  await openWorkflows()
  await waitFor(() => expect(rows()).toHaveLength(1))
  expect(screen.queryByRole('switch')).toBeNull()
})

test('a triggered run in Recent runs says what started it', async () => {
  mount({
    '/v1/worktrees/w1/workflows': { workflows: [], errors: [] } satisfies WorkflowListing,
    '/v1/workflow-runs?limit=10': [run('r1', 'Review a PR', { trigger: { triggerId: 'review', on: 'pr-opened', cause: 'PR #8 opened', event: { pr: { number: 8 } } } })],
  })
  await openWorkflows()
  const row = await waitFor(() => document.querySelector<HTMLElement>('[aria-label="Recent runs"] .workflows-row')!)
  expect(row.querySelector('.workflows-row-meta')!.textContent).toBe('PR #8 openedmainDone2m ago')
})

/** Tuesday 13 October 2026, 09:00 in Auckland. */
const TUESDAY_9AM = Date.UTC(2026, 9, 12, 20, 0)
const nightly = (extra: Partial<WorkflowTriggerState> = {}): WorkflowTriggerState => triggered('user:nightly', '~nightly', {
  on: 'schedule',
  enabled: true,
  schedule: {
    cadence: 'Every day at 09:00',
    timezone: 'Pacific/Auckland',
    nextDueAt: TUESDAY_9AM,
    last: { subject: '2026-10-11T20:00:00.000Z', outcome: 'started', runId: 'r1', reason: null, at: 0 },
    anchorAt: null,
    onDefaultBranch: true,
    defaultBranch: 'main',
  },
  ...extra,
})
const scheduleRoutes = (state: WorkflowTriggerState = nightly()) => ({
  '/v1/worktrees/w1/workflows': { workflows: [workflow('nightly', 'Nightly', 'user')], errors: [] } satisfies WorkflowListing,
  '/v1/worktrees/w1/workflow-triggers': { paused: false, triggers: [state] } satisfies WorkflowTriggers,
})
const scheduleRow = () => document.querySelector<HTMLElement>('.workflows-trigger')!

test('a schedule’s row says its cadence and zone, when it next runs and how its last slot went, and the section says when schedules run', async () => {
  const fake = mount(scheduleRoutes())
  await openWorkflows()
  const toggle = await screen.findByRole<HTMLInputElement>('switch', { name: 'Every day at 09:00 (Pacific/Auckland)' })
  expect(toggle.checked).toBe(true)
  expect(scheduleRow().querySelector('.workflows-trigger-schedule')!.textContent).toBe(' · next Tue 09:00 · last: started')
  expect(screen.getByText('Schedules run while Gouda is open or in the menu bar. A missed slot runs once when the Mac wakes or Gouda opens.')).toBeTruthy()

  fake.routes['/v1/worktrees/w1/workflow-triggers'] = { paused: false, triggers: [nightly({ enabled: false, schedule: { ...nightly().schedule!, nextDueAt: null, last: null } })] } satisfies WorkflowTriggers
  fake.emit('workflows:triggers-changed', { projectId: 'p1' })
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Every day at 09:00 (Pacific/Auckland)' }).checked).toBe(false))
  expect(scheduleRow().querySelector('.workflows-trigger-schedule')).toBeNull()
})

test('a schedule the default branch doesn’t have yet says it won’t run, with no next time, and can’t be run or show its history', async () => {
  mount(scheduleRoutes(nightly({ schedule: { ...nightly().schedule!, nextDueAt: null, onDefaultBranch: false } })))
  await openWorkflows()
  await screen.findByRole('switch', { name: 'Every day at 09:00 (Pacific/Auckland)' })
  expect(scheduleRow().querySelector('.workflows-trigger-schedule')!.textContent).toBe(' · Runs from main. Not there yet, so it won’t run')
  expect(within(scheduleRow()).getByRole<HTMLButtonElement>('button', { name: 'Run now' }).disabled).toBe(true)
  expect(screen.queryByRole('region', { name: 'History' })).toBeNull()
})

test('a review request’s trigger says it won’t run while the default branch doesn’t have it', async () => {
  const fake = mount(scheduleRoutes(triggered('user:nightly', 'asked', { on: 'review-requested', runsFrom: { branch: 'main', there: false } })))
  await openWorkflows()
  await screen.findByRole('switch', { name: 'When my review is requested' })
  expect(scheduleRow().querySelector('.workflows-trigger-schedule')!.textContent).toBe(' · Runs from main. Not there yet, so it won’t run')

  fake.routes['/v1/worktrees/w1/workflow-triggers'] = { paused: false, triggers: [triggered('user:nightly', 'asked', { on: 'review-requested', runsFrom: { branch: 'main', there: true } })] } satisfies WorkflowTriggers
  fake.emit('workflows:triggers-changed', { projectId: 'p1' })
  await waitFor(() => expect(scheduleRow().querySelector('.workflows-trigger-schedule')).toBeNull())
})

test('without a schedule the section doesn’t say when schedules run', async () => {
  mount({ ...scheduleRoutes(triggered('user:nightly', 'review')) })
  await openWorkflows()
  await screen.findByRole('switch', { name: 'When my PR opens' })
  expect(screen.queryByText('Schedules run while Gouda is open or in the menu bar. A missed slot runs once when the Mac wakes or Gouda opens.')).toBeNull()
})

test('a schedule’s History lists its recent slots, and a started one opens its run', async () => {
  const started = run('r1', 'Nightly', { workflowId: 'user:nightly' })
  const history: WorkflowScheduleHistory = {
    slots: [
      { subject: 'manual:6d1f', outcome: 'started', runId: 'r2', reason: null, at: TUESDAY_9AM - 3_600_000, worktreeId: null },
      { subject: '2026-10-12T20:00:00.000Z', outcome: 'skipped', runId: null, reason: 'the last scheduled run is still going.', at: TUESDAY_9AM, worktreeId: null },
      { subject: '2026-10-11T20:00:00.000Z', outcome: 'started', runId: 'r1', reason: null, at: TUESDAY_9AM - 86_400_000, worktreeId: 'w1' },
    ],
  }
  const historyPath = '/v1/worktrees/w1/workflow-triggers/history?workflowId=user%3Anightly&triggerId=%7Enightly'
  const fake = mount({
    ...scheduleRoutes(),
    [historyPath]: history,
    '/v1/worktrees/w1/workflow-runs': [started],
    '/v1/workflow-runs/r1': detail(started),
  })
  await openWorkflows()
  const fold = await screen.findByRole('region', { name: 'History' })
  expect(fake.calls.some((call) => call.path === historyPath)).toBe(false)

  fireEvent.click(within(fold).getByRole('button', { name: 'History' }))
  const slots = await waitFor(() => {
    const found = [...fold.querySelectorAll<HTMLElement>('.workflows-slot')]
    expect(found).toHaveLength(3)
    return found
  })
  expect(slots.map((slot) => slot.querySelector('.workflows-slot-when')!.textContent)).toEqual(['Run now · Tue 13 Oct, 08:00', 'Tue 13 Oct, 09:00', 'Mon 12 Oct, 09:00'])
  expect(slots.map((slot) => slot.querySelector('.workflows-slot-outcome')!.textContent)).toEqual(['started', 'skipped', 'started'])
  expect(within(slots[1]!).getByText('the last scheduled run is still going.')).toBeTruthy()
  expect(within(slots[0]!).queryByText('Open run')).toBeNull()

  fireEvent.click(within(slots[2]!).getByText('Open run'))
  await waitFor(() => expect(document.querySelector('.tool[title="Workflows"]')?.hasAttribute('data-active')).toBe(true))
  const selected = await waitFor(() => document.querySelector<HTMLElement>('[aria-label="Workflow runs"] [data-selected]')!)
  expect(selected.textContent).toContain('Nightly')
})

test('Run now runs the schedule, and asks first when its last run is still going', async () => {
  const runNow = '/v1/worktrees/w1/workflow-triggers/run-now'
  const bodies: unknown[] = []
  const fake = mount({
    ...scheduleRoutes(),
    [`POST ${runNow}`]: (body: { ignoreLive?: boolean }) => {
      bodies.push(body)
      if (!body.ignoreLive) throw new ApiError(409, 'schedule_running', 'The last scheduled run is still going.')
      return { subject: 'manual:1' }
    },
  })
  await openWorkflows()
  await screen.findByRole('switch', { name: 'Every day at 09:00 (Pacific/Auckland)' })
  fireEvent.click(within(scheduleRow()).getByText('Run now'))
  const dialog = await screen.findByRole('dialog', { name: 'Run Nightly now?' })
  expect(within(dialog).getByText('Its last scheduled run is still going. Run it again anyway?')).toBeTruthy()

  fireEvent.click(within(dialog).getByText('Cancel'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(bodies).toEqual([{ workflowId: 'user:nightly', triggerId: '~nightly' }])

  fireEvent.click(within(scheduleRow()).getByText('Run now'))
  fireEvent.click(within(await screen.findByRole('dialog', { name: 'Run Nightly now?' })).getByText('Run anyway'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(bodies.at(-1)).toEqual({ workflowId: 'user:nightly', triggerId: '~nightly', ignoreLive: true })

  fake.routes[`POST ${runNow}`] = new ApiError(409, 'not_on_default_branch', "This schedule isn't on main yet, so it won't run.")
  fireEvent.click(within(scheduleRow()).getByText('Run now'))
  expect(await screen.findByText("This schedule isn't on main yet, so it won't run.")).toBeTruthy()
})
