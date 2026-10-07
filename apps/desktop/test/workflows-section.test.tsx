import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { LoadedWorkflow, WorkflowListing } from '@gouda/plugin-workflows/contract.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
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
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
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
