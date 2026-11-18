import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { BadgeActionLog } from '@gouda/plugin-badges/contract.ts'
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
afterEach(() => cleanup())

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: 7, provisioning: null, order: 0, createdAt: 0,
}
const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }
const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000

const run = (extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: 'r1', worktreeId: 'w1', workflowId: 'user:review-db-tier', name: 'Move the review app database', status: 'running', posture: 'gated', error: null, usage,
  createdAt: minutesAgo(3), updatedAt: Date.now(), ...extra,
})
const step = (stepId: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: `row-${stepId}`, runId: 'r1', idx: 0, stepId, name: stepId, kind: 'terminal:command', status: 'pending', inputs: null, result: null,
  structured: null, sessionId: null, iteration: 0, error: null, usage, createdAt: minutesAgo(3), updatedAt: Date.now(), ...extra,
})
const detail = (summary: WorkflowRun, steps: WorkflowStep[]): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: steps.map((each) => ({ id: each.stepId, name: each.name, kind: each.kind })) },
  inputs: {}, outputs: null, deadlineAt: null, parent: null, children: [], worktrees: [], steps,
})
const action = (extra: Partial<BadgeActionLog> = {}): BadgeActionLog => ({
  id: 'a1', worktreeId: 'w1', badge: 'Review App', action: 'Restart', command: 'heroku ps:restart --app runn-pr-7-hasura', status: 'done',
  output: 'Restarting dynos... done\n', error: null, startedAt: minutesAgo(10), endedAt: minutesAgo(10), ...extra,
})

const moving = run()
const steps = [
  step('Check the tier', { status: 'done', structured: { exitCode: 0, passed: true, stdout: 'Tier: crunchy\n', stderr: '', truncated: false } }),
  step('Move the database', { status: 'running', liveOutput: '\x1b[32mMaintenance on\x1b[0m\n' }),
  step('Say it moved', { kind: 'gouda:notify' }),
]

function mount(routes: Record<string, unknown> = {}) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'logs', worktreeByProject: { p1: 'w1' } }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/workflows/catalog': { kinds: [] },
    '/v1/workflow-runs/worktrees': ['w1'],
    '/v1/worktrees/w1/workflow-runs': [moving],
    '/v1/workflow-runs/r1': detail(moving, steps),
    '/v1/worktrees/w1/badges/logs': [action()],
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const list = () => screen.findByRole('list', { name: 'Logs' })
const rows = async () => within(await list()).getAllByRole('button').map((row) => row.querySelector('.logs-row-name')!.textContent)
const shownLog = (name: string) => screen.findByRole('log', { name: `${name} log` })
const part = (log: HTMLElement, name: string) => within(log).getByRole('region', { name }).querySelector('.g-log-text')?.textContent

test('Logs lists the worktree’s runs and actions newest first, and opens on what’s running, its output so far and as it comes', async () => {
  const fake = mount()
  await waitFor(async () => expect(await rows()).toEqual(['Move the review app database', 'Review App: Restart']))
  expect(within(await list()).getByRole('button', { current: true }).textContent).toContain('Move the review app database')

  const log = await shownLog('Move the review app database')
  await waitFor(() => expect(part(log, 'Move the database')).toBe('Maintenance on\n'))
  expect(part(log, 'Check the tier')).toBe('Tier: crunchy')
  expect(within(log).queryByRole('region', { name: 'Say it moved' })).toBeNull()

  fake.emit('workflows:step-event', { runId: 'r1', stepId: 'Move the database', event: { type: 'stdout', text: 'Copying\r50%\r100%\n' } })
  fake.emit('workflows:step-event', { runId: 'other', stepId: 'Move the database', event: { type: 'stdout', text: 'not ours\n' } })
  fake.emit('workflows:step-event', { runId: 'r1', stepId: 'Move the database', event: { type: 'progress', text: 'not output' } })
  await waitFor(() => expect(part(log, 'Move the database')).toBe('Maintenance on\n100%\n'))

  const moved = run({ status: 'done' })
  fake.routes['/v1/worktrees/w1/workflow-runs'] = [moved]
  fake.routes['/v1/workflow-runs/r1'] = detail(moved, [
    steps[0]!,
    step('Move the database', { status: 'failed', error: 'The command exited 3: Maintenance mode failed.', structured: { exitCode: 3, passed: false, stdout: 'Maintenance on\n', stderr: 'Maintenance mode failed.\n', truncated: false } }),
  ])
  fake.emit('workflows:run-changed', { worktreeId: 'w1', runId: 'r1', rootRunId: 'r1', status: 'done' })
  await waitFor(() => expect(part(log, 'Move the database')).toBe('Maintenance on\nMaintenance mode failed.'))
  expect(within(log).getByRole('region', { name: 'Move the database' }).querySelector('.g-log-error')!.textContent).toBe('The command exited 3: Maintenance mode failed.')
})

test('a command action’s log shows the command as it ran and its output as it comes, and a new one joins the list', async () => {
  const fake = mount({ '/v1/worktrees/w1/workflow-runs': [run({ status: 'done', createdAt: minutesAgo(30) })] })
  fireEvent.click(await within(await list()).findByRole('button', { name: /Review App: Restart/ }))
  const log = await shownLog('Review App: Restart')
  expect(part(log, '$ heroku ps:restart --app runn-pr-7-hasura')).toBe('Restarting dynos... done\n')

  fake.emit('badges:action-log', action({ id: 'a2', action: 'Deploy', command: "gh pr edit 7 --add-label 'CI - Review App'", status: 'running', output: '', startedAt: Date.now(), endedAt: null }))
  await waitFor(async () => expect(await rows()).toEqual(['Review App: Deploy', 'Review App: Restart', 'Move the review app database']))
  fireEvent.click(within(await list()).getByRole('button', { name: /Review App: Deploy/ }))
  const deploy = await shownLog('Review App: Deploy')
  fake.emit('badges:action-output', { worktreeId: 'w1', logId: 'a2', text: 'https://github.com/acme/widgets/pull/7\n' })
  fake.emit('badges:action-output', { worktreeId: 'w2', logId: 'a2', text: 'elsewhere\n' })
  await waitFor(() => expect(part(deploy, "$ gh pr edit 7 --add-label 'CI - Review App'")).toBe('https://github.com/acme/widgets/pull/7\n'))
})

test('Logs with nothing to show says what will', async () => {
  mount({ '/v1/worktrees/w1/workflow-runs': [], '/v1/worktrees/w1/badges/logs': [] })
  expect(await screen.findByText('No logs yet')).toBeTruthy()
})
