import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { LinearIssueDetail, LinearIssueSummary } from '@gouda/plugin-linear/contract.ts'
import type { CachedSourceDetail, SourceConnection, SourceLink } from '@gouda/plugin-sources/contract.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const url = (identifier: string) => `https://linear.app/acme/issue/${identifier}`

const link = (identifier: string, title: string): SourceLink => ({ worktreeId: 'feature', provider: 'linear', connectionId: 'c1', identifier, title, url: url(identifier), linkedAt: 1 })

function issue(identifier: string, title: string): Record<string, CachedSourceDetail<LinearIssueDetail, LinearIssueSummary>> {
  const summary: LinearIssueSummary = {
    id: `uuid-${identifier}`, identifier, title, url: url(identifier), branchName: identifier.toLowerCase(), priority: 0, priorityLabel: 'No priority',
    updatedAt: 0, state: { name: 'In Progress', type: 'started', color: '#f2c94c' }, assignee: null, labels: [],
  }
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

function mount(links: SourceLink[]) {
  return mountShell({
    '/v1/sources/connections': [acme],
    '/v1/sources/links': links,
    ...issue('ENG-42', 'Fix login'),
    ...issue('ENG-7', 'Tidy footer'),
  })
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
  expect(screen.queryByRole('toolbar', { name: 'Linked issues' })).toBeNull()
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
