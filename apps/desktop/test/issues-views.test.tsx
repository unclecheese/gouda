import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { LinearIssueDetail, LinearIssueSummary } from '@gouda/plugin-linear/contract.ts'
import type { CachedSourceDetail, ProjectSource, SourceConnection, SourceItem, SourceItemList } from '@gouda/plugin-sources/contract.ts'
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
