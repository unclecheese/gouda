import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { LinearIssueDetail, LinearIssueSummary } from '@gouda/plugin-linear/contract.ts'
import type { CachedSourceDetail, IssueView, ProjectSource, SourceConnection, SourceItem, SourceItemList } from '@gouda/plugin-sources/contract.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const MAPPED: ProjectSource[] = [{ connectionId: 'c1', scopeId: 'team:t-eng' }]
const ITEMS = '/v1/projects/p1/sources/linear/items'
const url = (identifier: string) => `https://linear.app/acme/issue/${identifier}`

const summaryOf = (identifier: string, title: string): LinearIssueSummary => ({
  id: `uuid-${identifier}`, identifier, title, url: url(identifier), branchName: identifier.toLowerCase(), priority: 0, priorityLabel: 'No priority',
  updatedAt: 0, state: { name: 'In Progress', type: 'started', color: '#f2c94c' }, assignee: null, labels: [],
})
const item = (identifier: string, title: string): SourceItem => ({ provider: 'linear', connectionId: 'c1', identifier, title, url: url(identifier), summary: summaryOf(identifier, title) })
const list = (...items: SourceItem[]): SourceItemList => ({ items, failures: [] })

function detail(identifier: string, title: string): Record<string, CachedSourceDetail<LinearIssueDetail, LinearIssueSummary>> {
  const summary = summaryOf(identifier, title)
  const full: LinearIssueDetail = {
    ...summary, description: `${title}, described.`, createdAt: 0, creator: null, estimate: null, dueDate: null, team: { key: 'ENG', name: 'Engineering' },
    project: null, scopeIds: ['team:t-eng'], cycle: null, attachments: [], parent: null, children: [], relations: [], comments: [], activity: [],
  }
  return {
    [`/v1/sources/linear/items/${identifier}?connection=c1`]: {
      provider: 'linear', connectionId: 'c1', identifier, title, url: url(identifier), summary, detail: full, fetchedAt: Date.now(), stale: null,
    },
  }
}

function mount(routes: Record<string, unknown> = {}) {
  localStorage.setItem('gouda.ui', JSON.stringify({ section: 'issues' }))
  return mountShell({
    '/v1/sources/connections': [acme],
    '/v1/projects/p1/sources': MAPPED,
    [ITEMS]: list(item('ENG-4', 'Fix login'), item('ENG-9', 'Tidy footer')),
    ...detail('ENG-4', 'Fix login'),
    ...detail('ENG-9', 'Tidy footer'),
    ...routes,
  })
}

const issues = async () => within(await screen.findByRole('list', { name: 'Linear issues' }))
const pick = async (title: string) => fireEvent.click((await (await issues()).findByText(title)).closest('button')!)

test('picking one issue after another reads each beside the list', async () => {
  mount()
  await pick('Fix login')
  expect(await screen.findByRole('article', { name: 'ENG-4 Fix login' })).toBeTruthy()
  await pick('Tidy footer')
  expect(await screen.findByRole('article', { name: 'ENG-9 Tidy footer' })).toBeTruthy()
  expect(screen.queryByRole('article', { name: 'ENG-4 Fix login' })).toBeNull()
})

const VIEWS: IssueView[] = [
  { id: 'linear-mine', provider: 'linear', name: 'Assigned to me', query: 'assignee:@me' },
  { id: 'errors', provider: 'rollbar', name: 'Loud errors', query: 'level:error' },
]
const asked = (fake: ReturnType<typeof mount>) => fake.calls.filter((c) => c.path.startsWith(ITEMS) && !c.path.includes('/items/')).map((c) => c.path.slice(ITEMS.length))
const picker = () => screen.getByRole('combobox', { name: 'View' }) as HTMLSelectElement
const rowTitles = async () => (await issues()).queryAllByRole('listitem').map((row) => row.textContent)

test('a saved view narrows the list by its terms, with what’s typed after them, and is remembered for the project', async () => {
  const fake = mount({
    '/v1/sources/views': VIEWS,
    [`${ITEMS}?q=${encodeURIComponent('assignee:@me')}`]: list(item('ENG-4', 'Fix login')),
    [`${ITEMS}?q=${encodeURIComponent('assignee:@me login')}`]: list(item('ENG-4', 'Fix login')),
  })
  await waitFor(async () => expect(await rowTitles()).toHaveLength(2))
  expect([...picker().options].map((option) => option.textContent)).toEqual(['All open', 'Assigned to me'])

  fireEvent.change(picker(), { target: { value: 'linear-mine' } })
  await waitFor(async () => expect(await rowTitles()).toHaveLength(1))
  fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'login' } })
  await waitFor(() => expect(asked(fake)).toEqual(['', `?q=${encodeURIComponent('assignee:@me')}`, `?q=${encodeURIComponent('assignee:@me login')}`]))
  expect(JSON.parse(localStorage.getItem('gouda.issues.views')!)).toEqual({ 'p1\nlinear': 'linear-mine' })
})

test('a view with nothing in it says so by name', async () => {
  localStorage.setItem('gouda.issues.views', JSON.stringify({ 'p1\nlinear': 'linear-mine' }))
  const fake = mount({ '/v1/sources/views': VIEWS, [`${ITEMS}?q=${encodeURIComponent('assignee:@me')}`]: list() })
  expect(await screen.findByText('No issues in Assigned to me.')).toBeTruthy()
  expect(asked(fake)).toEqual([`?q=${encodeURIComponent('assignee:@me')}`])
})

test('a view is made and deleted from the Issues list, saving every view, another source’s kept as it was', async () => {
  let saved: IssueView[] = VIEWS
  const fake = mount({
    '/v1/sources/views': VIEWS,
    'PUT /v1/sources/views': (body: Array<Partial<IssueView>>) => (saved = body.map((view, i) => ({ id: view.id ?? `new-${i}`, provider: view.provider!, name: view.name!, query: view.query! }))),
    [`${ITEMS}?q=${encodeURIComponent('label:Bug')}`]: list(item('ENG-9', 'Tidy footer')),
  })
  fireEvent.click(await screen.findByRole('button', { name: 'New view' }))
  const made = await screen.findByRole('dialog', { name: 'New view' })
  expect(within(made).getByText('creator:')).toBeTruthy()
  fireEvent.input(within(made).getByLabelText('Name'), { target: { value: 'Bugs' } })
  fireEvent.input(within(made).getByLabelText('Search terms'), { target: { value: 'label:Bug' } })
  fireEvent.click(within(made).getByRole('button', { name: 'Save' }))
  await waitFor(async () => expect(await rowTitles()).toHaveLength(1))
  expect(fake.calls.filter((c) => c.method === 'PUT')).toEqual([
    { method: 'PUT', path: '/v1/sources/views', body: [...VIEWS, { provider: 'linear', name: 'Bugs', query: 'label:Bug' }] },
  ])
  expect(picker().value).toBe('new-2')

  fireEvent.click(screen.getByRole('button', { name: 'Edit or delete view' }))
  const remove = within(await screen.findByRole('dialog', { name: 'Edit view' })).getByRole('button', { name: 'Delete' })
  fireEvent.click(remove)
  fireEvent.click(remove)
  await waitFor(async () => expect(await rowTitles()).toHaveLength(2))
  expect(saved).toEqual(VIEWS)
  expect(picker().value).toBe('')
})
