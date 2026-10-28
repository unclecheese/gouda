import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { LinearIssueDetail, LinearIssueSummary } from '@gouda/plugin-linear/contract.ts'
import type { CachedSourceDetail, SourceConnection, SourceItem, SourceItemList, SourceLink } from '@gouda/plugin-sources/contract.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const url = (identifier: string) => `https://linear.app/acme/issue/${identifier}`

const link = (identifier: string, title: string, worktreeId = 'feature'): SourceLink => ({ worktreeId, provider: 'linear', connectionId: 'c1', identifier, title, url: url(identifier), linkedAt: 1 })

const summaryOf = (identifier: string, title: string): LinearIssueSummary => ({
  id: `uuid-${identifier}`, identifier, title, url: url(identifier), branchName: identifier.toLowerCase(), priority: 0, priorityLabel: 'No priority',
  updatedAt: 0, state: { name: 'In Progress', type: 'started', color: '#f2c94c' }, assignee: null, labels: [],
})

const item = (identifier: string, title: string): SourceItem => ({ provider: 'linear', connectionId: 'c1', identifier, title, url: url(identifier), summary: summaryOf(identifier, title) })
const list = (...items: SourceItem[]): SourceItemList => ({ items, failures: [] })

function issue(identifier: string, title: string): Record<string, CachedSourceDetail<LinearIssueDetail, LinearIssueSummary>> {
  const summary = summaryOf(identifier, title)
  const detail: LinearIssueDetail = {
    ...summary, description: `${title}, described.`, createdAt: 0, creator: null, estimate: null, dueDate: null, team: { key: 'ENG', name: 'Engineering' },
    project: null, scopeIds: ['team:t-eng'], cycle: null, attachments: [], parent: null, children: [], relations: [], comments: [], activity: [],
  }
  return {
    [`/v1/sources/linear/items/${identifier}?connection=c1`]: {
      provider: 'linear', connectionId: 'c1', identifier, title, url: url(identifier), summary, detail, fetchedAt: Date.now(), stale: null,
    },
  }
}

const tool = () => document.querySelector<HTMLButtonElement>('.tool[title="Issue"]')
const row = (name: string) => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === name)

function mount(links: SourceLink[], routes: Record<string, unknown> = {}) {
  return mountShell({
    '/v1/sources/connections': [acme],
    '/v1/sources/links': links,
    ...issue('ENG-42', 'Fix login'),
    ...issue('ENG-7', 'Tidy footer'),
    ...routes,
  })
}

const MAPPED = {
  '/v1/projects/p1/sources': [{ connectionId: 'c1', scopeId: 'team:t-eng' }],
  '/v1/projects/p1/sources/linear/items': list(item('ENG-42', 'Fix login'), item('ENG-7', 'Tidy footer')),
  '/v1/projects/p1/sources/linear/items?q=tidy': list(item('ENG-7', 'Tidy footer')),
}

test('the Issue tool shows for a worktree linked to an issue, and reads the issue in full', async () => {
  mount([link('ENG-42', 'Fix login')])
  await waitFor(() => expect(row('lonely')).toBeTruthy())
  fireEvent.click(row('lonely')!)
  await waitFor(() => expect(document.querySelector('.tool[title="Agent"]')).toBeTruthy())
  expect(tool()).toBeNull()

  fireEvent.click(row('feature')!)
  await waitFor(() => expect(tool()).not.toBeNull())
  fireEvent.click(tool()!)
  expect(await screen.findByRole('article', { name: 'ENG-42 Fix login' })).toBeTruthy()
  expect(screen.getByText('Fix login, described.')).toBeTruthy()
  expect(within(screen.getByRole('toolbar', { name: 'Linked issues' })).queryByText('ENG-42')).toBeNull()
})

test('a worktree linked to several issues switches between them, and the tool comes and goes with its links', async () => {
  const fake = mount([])
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature')!)
  await waitFor(() => expect(document.querySelector('.tool[title="Agent"]')).toBeTruthy())
  expect(tool()).toBeNull()

  fake.emit('sources:links', { worktreeId: 'feature', links: [link('ENG-42', 'Fix login'), link('ENG-7', 'Tidy footer')] })
  await waitFor(() => expect(tool()).not.toBeNull())
  fireEvent.click(tool()!)
  expect(await screen.findByRole('article', { name: 'ENG-42 Fix login' })).toBeTruthy()
  fireEvent.click(within(screen.getByRole('toolbar', { name: 'Linked issues' })).getByText('ENG-7'))
  expect(await screen.findByRole('article', { name: 'ENG-7 Tidy footer' })).toBeTruthy()

  fake.emit('sources:links', { worktreeId: 'feature', links: [] })
  await waitFor(() => expect(tool()).toBeNull())
  expect(document.querySelector('.tool[title="Agent"]')!.getAttribute('aria-pressed')).toBe('true')
})

test('a worktree linked to no issue has the Issue tool once its project shows issues, which searches them and links the one picked', async () => {
  const fake = mount([], { '/v1/sources/projects': [], ...MAPPED, 'POST /v1/worktrees/lonely/links': [link('ENG-7', 'Tidy footer', 'lonely')] })
  await waitFor(() => expect(row('lonely')).toBeTruthy())
  fireEvent.click(row('lonely')!)
  await waitFor(() => expect(document.querySelector('.tool[title="Agent"]')).toBeTruthy())
  expect(tool()).toBeNull()

  fake.emit('sources:projects', { projectId: 'p1', sources: [{ connectionId: 'c1', scopeId: 'team:t-eng' }] })
  await waitFor(() => expect(tool()).not.toBeNull())
  fireEvent.click(tool()!)
  expect(await screen.findByText('No issue linked')).toBeTruthy()
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2))

  fireEvent.input(screen.getByPlaceholderText('Search by title or identifier'), { target: { value: 'tidy' } })
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1))
  fireEvent.click(screen.getByRole('option'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/lonely/links', body: { provider: 'linear', connectionId: 'c1', identifier: 'ENG-7' } }))

  fake.emit('sources:links', { worktreeId: 'lonely', links: [link('ENG-7', 'Tidy footer', 'lonely')] })
  expect(await screen.findByRole('article', { name: 'ENG-7 Tidy footer' })).toBeTruthy()
})

test('unlinking the issue leaves the tool offering the search again', async () => {
  const fake = mount([link('ENG-42', 'Fix login')], { '/v1/sources/projects': ['p1'], ...MAPPED })
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature')!)
  await waitFor(() => expect(tool()).not.toBeNull())
  fireEvent.click(tool()!)
  expect(await screen.findByRole('article', { name: 'ENG-42 Fix login' })).toBeTruthy()

  fireEvent.click(screen.getByTitle('Unlink ENG-42 from this worktree'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/worktrees/feature/links?provider=linear&connection=c1&identifier=ENG-42' }))
  fake.emit('sources:links', { worktreeId: 'feature', links: [] })
  expect(await screen.findByText('No issue linked')).toBeTruthy()
  expect(tool()).not.toBeNull()
})
