import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ListedPull, PullListPage } from '@gouda/plugin-github/contract.ts'
import type { ProjectSource, SourceConnection, SourceItem, SourceItemList } from '@gouda/plugin-sources/contract.ts'
import type { LoadedWorkflow, WorkflowListing } from '@gouda/plugin-workflows/contract.ts'
import { parseWorkflowToml } from '@gouda/plugin-workflows/toml.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const worktree = (id: string, name: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId: 'p1', name, branch: name, path: `/code/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0, ...extra,
})
const WORKTREES = [worktree('main', 'Main', { isPrimary: true, branch: 'main' }), worktree('feature', 'feature', { prNumber: 7 }), worktree('lonely', 'lonely')]

const loaded = (file: string, text: string): LoadedWorkflow => ({ ...parseWorkflowToml(text, file), id: `repo:${file}`, layer: 'repo', file }) as LoadedWorkflow
const flow = (name: string, input: string) => `format_version = 1\nname = "${name}"\n${input}\n[[steps]]\nid = "a"\nname = "A"\nkind = "gate-human"\nprompt = "Look"\n`
const INCUBATE = loaded('incubate', flow('Incubate a PR', '[[inputs]]\nname = "pr_number"\nrequired = true\nfor = "pr"\n[[inputs]]\nname = "depth"\ndefault = "light"'))
const TRIAGE = loaded('triage', flow('Triage', '[[inputs]]\nname = "issue"\nrequired = true\nfor = "issue"'))
const PLAIN = loaded('plain', flow('Plain', '[[inputs]]\nname = "pr_number"'))
const REVIEW = loaded('review', flow('Review', '[[inputs]]\nname = "pr"\nrequired = true\nfor = "pr"\n[[inputs]]\nname = "focus"\nrequired = true\n[[inputs]]\nname = "depth"\ndefault = "light"'))
const listing = (...workflows: LoadedWorkflow[]): WorkflowListing => ({ workflows, errors: [] })

const LIST = '/v1/projects/p1/pulls'
const listed = (number: number, extra: Partial<ListedPull> = {}): ListedPull => ({
  number, title: `Pull ${number}`, url: `https://github.com/acme/widgets/pull/${number}`, state: 'open', draft: false, author: 'octocat',
  headRef: `branch-${number}`, baseRef: 'main', fork: false, updatedAt: Date.now(), reviewDecision: null, mergeStateStatus: 'CLEAN',
  checks: null, reviewRequests: [], teamReviewRequests: [], stackedOn: null, worktreeId: null, assignees: [], ...extra,
})
const page = (pulls: ListedPull[]): PullListPage => ({ pulls, more: false, stale: null })

const menuItems = () => within(screen.getByRole('menu')).getAllByRole('menuitem')
const pullRow = async (number: number) =>
  (await within(await screen.findByRole('list', { name: 'Pull requests' })).findByText(`#${number}`)).closest<HTMLElement>('[role="listitem"]')!
const runs = (fake: ReturnType<typeof mountShell>) => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/workflow-runs'))

test('right-clicking a pull request runs a workflow with an input for one straight away, in its worktree with the number and defaults filled in', async () => {
  const fake = mountShell({
    '/v1/worktrees': WORKTREES,
    [`${LIST}?state=open&filter=all`]: page([listed(7, { worktreeId: 'feature' }), listed(9)]),
    '/v1/worktrees/feature/workflows': listing(INCUBATE, TRIAGE, PLAIN),
    '/v1/worktrees/main/workflows': listing(INCUBATE, TRIAGE, PLAIN),
    'POST /v1/worktrees/feature/workflow-runs': { id: 'r1' },
    'POST /v1/worktrees/main/workflow-runs': { id: 'r2' },
  })
  fireEvent.click((await screen.findAllByTitle('GitHub')).find((el) => el.classList.contains('section-item'))!)

  fireEvent.contextMenu(await pullRow(9))
  await waitFor(() => expect(menuItems().map((item) => item.textContent)).toEqual(['Run Incubate a PR']))
  fireEvent.click(menuItems()[0]!)
  await waitFor(() => expect(runs(fake)).toEqual([
    { method: 'POST', path: '/v1/worktrees/main/workflow-runs', body: { workflowId: 'repo:incubate', inputs: { pr_number: '9', depth: 'light' } } },
  ]))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(await screen.findByText('Started Incubate a PR on #9 in Main.')).toBeTruthy()
  expect(screen.getByRole('list', { name: 'Pull requests' })).toBeTruthy()

  fireEvent.contextMenu(await pullRow(7))
  await waitFor(() => expect(menuItems().map((item) => item.textContent)).toEqual(['Run Incubate a PR']))
  fireEvent.click(menuItems()[0]!)
  await waitFor(() => expect(runs(fake).at(-1)).toEqual(
    { method: 'POST', path: '/v1/worktrees/feature/workflow-runs', body: { workflowId: 'repo:incubate', inputs: { pr_number: '7', depth: 'light' } } },
  ))
})

test('a workflow that needs more than the pull request asks only for the rest', async () => {
  const fake = mountShell({
    '/v1/worktrees': WORKTREES,
    [`${LIST}?state=open&filter=all`]: page([listed(9)]),
    '/v1/worktrees/main/workflows': listing(REVIEW),
    'POST /v1/worktrees/main/workflow-runs': { id: 'r1' },
  })
  fireEvent.click((await screen.findAllByTitle('GitHub')).find((el) => el.classList.contains('section-item'))!)

  fireEvent.contextMenu(await pullRow(9))
  await waitFor(() => expect(menuItems().map((item) => item.textContent)).toEqual(['Run Review…']))
  fireEvent.click(menuItems()[0]!)
  const dialog = await screen.findByRole('dialog', { name: 'Run Review' })
  expect(within(dialog).getByText('Runs on #9 in Main.')).toBeTruthy()
  expect(within(dialog).queryByLabelText('pr')).toBeNull()
  fireEvent.input(within(dialog).getByLabelText('focus'), { target: { value: 'tests' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Run' }))
  await waitFor(() => expect(runs(fake)).toEqual([
    { method: 'POST', path: '/v1/worktrees/main/workflow-runs', body: { workflowId: 'repo:review', inputs: { pr: '9', focus: 'tests', depth: 'light' } } },
  ]))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(await screen.findByText('Started Review on #9 in Main.')).toBeTruthy()
  expect(screen.getByRole('list', { name: 'Pull requests' })).toBeTruthy()
})

test('with no workflow for pull requests, the menu says how to offer one', async () => {
  mountShell({
    '/v1/worktrees': WORKTREES,
    [`${LIST}?state=open&filter=all`]: page([listed(9)]),
    '/v1/worktrees/main/workflows': listing(PLAIN),
  })
  fireEvent.click((await screen.findAllByTitle('GitHub')).find((el) => el.classList.contains('section-item'))!)
  fireEvent.contextMenu(await pullRow(9))
  const [only] = await waitFor(() => menuItems())
  expect(only!.textContent).toBe('No workflows run on pull requests')
  expect((only as HTMLButtonElement).disabled).toBe(true)
  expect(only!.title).toBe('Set for = "pr" on a workflow\'s input to run it from here.')
})

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const MAPPED: ProjectSource[] = [{ connectionId: 'c1', scopeId: 'team:t-eng' }]
const issue = (identifier: string): SourceItem => ({
  provider: 'linear', connectionId: 'c1', identifier, title: `Issue ${identifier}`, url: `https://linear.app/acme/issue/${identifier}`,
  summary: { id: identifier, identifier, title: `Issue ${identifier}`, url: '', branchName: '', priority: 0, priorityLabel: '', updatedAt: 0, state: { name: 'Todo', type: 'unstarted', color: '#bbb' }, assignee: null, labels: [] },
})

test('right-clicking an issue runs a workflow with an input for one straight away, in the worktree started from it or else Main', async () => {
  localStorage.setItem('gouda.ui', JSON.stringify({ section: 'issues' }))
  const fake = mountShell({
    '/v1/worktrees': [...WORKTREES, worktree('eng-4', 'ENG-4 Fix login', { origin: { kind: 'issue', provider: 'linear', identifier: 'ENG-4' } })],
    '/v1/sources/connections': [acme],
    '/v1/projects/p1/sources': MAPPED,
    '/v1/projects/p1/sources/linear/mine': { items: [], failures: [] } satisfies SourceItemList,
    '/v1/projects/p1/sources/linear/items': { items: [issue('ENG-4'), issue('ENG-9')], failures: [] } satisfies SourceItemList,
    '/v1/worktrees/eng-4/workflows': listing(INCUBATE, TRIAGE),
    '/v1/worktrees/main/workflows': listing(INCUBATE, TRIAGE),
    'POST /v1/worktrees/eng-4/workflow-runs': { id: 'r1' },
    'POST /v1/worktrees/main/workflow-runs': { id: 'r2' },
  })
  const row = async (identifier: string) =>
    (await within(await screen.findByRole('list', { name: 'Linear issues' })).findByText(`Issue ${identifier}`)).closest<HTMLElement>('[role="listitem"]')!

  fireEvent.contextMenu(await row('ENG-4'))
  await waitFor(() => expect(menuItems().map((item) => item.textContent)).toEqual(['Run Triage']))
  fireEvent.click(menuItems()[0]!)
  await waitFor(() => expect(runs(fake)).toEqual([
    { method: 'POST', path: '/v1/worktrees/eng-4/workflow-runs', body: { workflowId: 'repo:triage', inputs: { issue: 'ENG-4' } } },
  ]))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(await screen.findByText('Started Triage on ENG-4 in ENG-4 Fix login.')).toBeTruthy()

  fireEvent.contextMenu(await row('ENG-9'))
  await waitFor(() => expect(menuItems().map((item) => item.textContent)).toEqual(['Run Triage']))
  fireEvent.click(menuItems()[0]!)
  await waitFor(() => expect(runs(fake).at(-1)).toEqual(
    { method: 'POST', path: '/v1/worktrees/main/workflow-runs', body: { workflowId: 'repo:triage', inputs: { issue: 'ENG-9' } } },
  ))
})
