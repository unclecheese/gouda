import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { WorkflowChildRun, WorkflowRun, WorkflowRunDetail, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { ApiError } from '@gouda/ui/errors.ts'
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
const worktree = (id: string, name: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId: 'p1', name, branch: name, path: `/code/alpha.worktrees/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0, ...extra,
})
const main = worktree('w1', 'main', { isPrimary: true, path: '/code/alpha' })
const spike = worktree('w2', 'Ship: Spike', { branch: 'main-wf-r1-spike', origin: { kind: 'workflow', runId: 'r1', stepId: 'spike' } })

const nothing = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }
const started = Date.now() - 60_000
const ship = (status: WorkflowRun['status']): WorkflowRun => ({
  id: 'r1', worktreeId: 'w1', workflowId: 'repo:ship', name: 'Ship', status, posture: 'gated', error: null, usage: nothing, createdAt: started, updatedAt: started,
})
const step = (stepId: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: `r1-${stepId}`, runId: 'r1', idx: 0, stepId, name: `Step ${stepId}`, kind: 'test:other', status: 'done', inputs: null, result: null,
  structured: null, sessionId: null, iteration: 0, error: null, usage: nothing, createdAt: started, updatedAt: started, ...extra,
})
const detail = (summary: WorkflowRun, steps: WorkflowStep[], extra: Partial<WorkflowRunDetail> = {}): WorkflowRunDetail => ({
  ...summary, def: { formatVersion: 1, name: summary.name, steps: [] }, inputs: {}, outputs: null, deadlineAt: null, parent: null, children: [], worktrees: [], steps, ...extra,
})
const childRun = (extra: Partial<WorkflowChildRun> = {}): WorkflowChildRun => ({
  stepId: 'check', key: null, runId: 'r2', worktreeId: 'w2', name: 'Check', status: 'done', error: null, result: null, outputs: null, usage: nothing, ...extra,
})

function mount(routes: Record<string, unknown>) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'workflows', worktreeByProject: { p1: 'w1' } }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [main, spike], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/workflows/catalog': { kinds: [] }, '/v1/workflow-runs/worktrees': ['w1', 'w2'],
    '/v1/worktrees/w1/workflow-runs': [ship('done')],
    '/v1/worktrees/w2/workflow-runs': [],
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const sidebarRow = (name: string) => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((row) => row.querySelector('.wt-name')?.textContent === name)!
const selectedWorktree = () => document.querySelector('.wt-row[data-selected] .wt-name')?.textContent
const posts = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((call) => call.method === 'POST').map((call) => [call.path, call.body])

test('a worktree a workflow made is badged in the sidebar, and the step that works in it goes there', async () => {
  mount({ '/v1/workflow-runs/r1': detail(ship('done'), [step('spike', { name: 'Spike', worktreeId: 'w2' })]) })

  await waitFor(() => expect(document.querySelector('.workflows-step-name')?.textContent).toBe('Spike'))
  expect(sidebarRow('Ship: Spike').querySelector('.wt-origin')?.textContent).toBe('workflow')
  expect(sidebarRow('main').querySelector('.wt-origin')).toBeNull()
  const line = document.querySelector<HTMLElement>('.workflows-step-worktree')!
  expect(line.textContent).toBe('Works in Ship: Spike')

  fireEvent.click(within(line).getByRole('button', { name: 'Ship: Spike' }))

  await waitFor(() => expect(selectedWorktree()).toBe('Ship: Spike'))
})

test('a child run in a worktree of its own names it, and the name goes there', async () => {
  mount({
    '/v1/workflow-runs/r1': detail(ship('done'), [step('check', { name: 'Check it', kind: 'workflow' })], { children: [childRun()] }),
  })

  const row = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.workflows-child')
    if (!found) throw new Error('no child row yet')
    return found
  })
  fireEvent.click(within(row).getByRole('button', { name: 'Ship: Spike' }))

  await waitFor(() => expect(selectedWorktree()).toBe('Ship: Spike'))
})

test('a finished run archives its child worktrees after a confirm, and again with their changes once told it would lose them', async () => {
  const made = { id: 'w2', name: 'Ship: Spike', branch: 'main-wf-r1-spike' }
  const fake = mount({
    '/v1/workflow-runs/r1': detail(ship('done'), [step('spike', { worktreeId: 'w2' })], { worktrees: [made] }),
    'POST /v1/workflow-runs/r1/archive-worktrees': (body: { force?: boolean }) => {
      if (!body.force) throw new ApiError(409, 'worktree_dirty', 'Ship: Spike has 2 uncommitted changes.')
      return detail(ship('done'), [step('spike', { worktreeId: 'w2' })])
    },
  })

  fireEvent.click(await screen.findByRole('button', { name: 'Archive child worktrees' }))
  expect(posts(fake)).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Archive 1 worktree?' }))

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Ship: Spike has 2 uncommitted changes. Archiving deletes them.')
  fireEvent.click(within(alert).getByRole('button', { name: 'Archive anyway' }))

  await waitFor(() => expect(screen.queryByRole('button', { name: 'Archive child worktrees' })).toBeNull())
  expect(screen.queryByRole('alert')).toBeNull()
  expect(posts(fake)).toEqual([['/v1/workflow-runs/r1/archive-worktrees', {}], ['/v1/workflow-runs/r1/archive-worktrees', { force: true }]])
})

test('a live run doesn’t offer to archive the worktrees it made', async () => {
  mount({
    '/v1/worktrees/w1/workflow-runs': [ship('running')],
    '/v1/workflow-runs/r1': detail(ship('running'), [step('spike', { status: 'running', worktreeId: 'w2' })], { worktrees: [{ id: 'w2', name: 'Ship: Spike', branch: 'main-wf-r1-spike' }] }),
  })

  await screen.findByRole('button', { name: 'Cancel run' })
  expect(screen.queryByRole('button', { name: 'Archive child worktrees' })).toBeNull()
})
