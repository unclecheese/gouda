import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ProjectSource, SourceConnection, SourceItem, SourceItemList, SourceLink } from '@gouda/plugin-sources/contract.ts'
import type { LinearIssueSummary } from '@gouda/plugin-linear/contract.ts'
import { linearRefs } from '@gouda/plugin-linear/client/view.tsx'
import { openPr, PR_PATH, pullDetail, section } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const LOOKUP = 'POST /v1/sources/linear/lookup'
const LINKS = '/v1/worktrees/feature/links'

function issue(identifier: string, given: Partial<LinearIssueSummary> = {}, connectionId = 'c1'): SourceItem<LinearIssueSummary> {
  const summary: LinearIssueSummary = {
    id: `uuid-${identifier}`,
    identifier,
    title: `Issue ${identifier}`,
    url: `https://linear.app/acme/issue/${identifier}/issue-${identifier.toLowerCase()}`,
    branchName: identifier.toLowerCase(),
    priority: 0,
    priorityLabel: 'No priority',
    updatedAt: Date.now() - 3_600_000,
    state: { name: 'In Progress', type: 'started', color: '#f2c94c' },
    assignee: null,
    labels: [],
    ...given,
  }
  return { provider: 'linear', connectionId, identifier, title: summary.title, url: summary.url, summary }
}

const link = (identifier: string, title: string): SourceLink => ({
  provider: 'linear', connectionId: 'c1', identifier, title, url: `https://linear.app/acme/issue/${identifier}/x`, worktreeId: 'feature', linkedAt: 1,
})

const described = (body: string) => ({ [PR_PATH]: pullDetail({ pull: { body } }) })

const BODY = [
  'Fixes https://linear.app/acme/issue/ENG-42/fix-login and tidies up.',
  'See also linear.app/acme/issue/eng-42 and https://linear.app/acme/issue/ENG-7.',
].join('\n')

test('finds Linear issue URLs once each, by workspace', () => {
  expect(linearRefs(BODY)).toEqual([
    { identifier: 'ENG-42', url: 'https://linear.app/acme/issue/ENG-42' },
    { identifier: 'ENG-7', url: 'https://linear.app/acme/issue/ENG-7' },
  ])
  expect(linearRefs('https://linear.app/globex/issue/ENG-42 https://example.com/issue/ENG-1')).toEqual([{ identifier: 'ENG-42', url: 'https://linear.app/globex/issue/ENG-42' }])
})

test("lists the worktree's linked issues and the ones the description links to, with their titles and states, looked up together", async () => {
  const lookup = vi.fn((): SourceItemList => ({
    items: [
      issue('ENG-3', { title: 'Picked by hand', state: { name: 'Todo', type: 'unstarted', color: '#bbb' } }),
      issue('ENG-42', { title: 'Fix login' }),
      issue('ENG-42', { title: 'Globex billing', url: 'https://linear.app/globex/issue/ENG-42/globex-billing' }, 'c2'),
    ],
    failures: [],
  }))
  await openPr({
    ...described(BODY),
    '/v1/sources/connections': [acme, { ...acme, id: 'c2', label: 'Linear · Globex' }],
    [LINKS]: [link('ENG-3', 'Picked by hand')],
    [LOOKUP]: lookup,
  })
  const fold = await waitFor(() => {
    const found = section('Linked issues')
    expect(found).not.toBeNull()
    return found!
  })
  const rows = await within(fold).findAllByRole('listitem')
  await waitFor(() => expect(within(fold).queryByText('Fix login')).not.toBeNull())
  expect(within(fold).getAllByRole('listitem').map((row) => row.textContent)).toEqual([
    expect.stringContaining('Picked by hand'),
    expect.stringContaining('Fix login'),
    expect.stringContaining('ENG-7'),
  ])
  expect(rows).toHaveLength(3)
  expect(within(fold).getByTitle('Todo')).toBeTruthy()
  expect(within(fold).getByTitle('In Progress')).toBeTruthy()
  expect(within(fold).queryByText('Globex billing')).toBeNull()
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(lookup.mock.calls[0]).toEqual([{ identifiers: ['ENG-3', 'ENG-42', 'ENG-7'] }, {}])
})

test('picking a linked issue opens it in the Issues section', async () => {
  const MAPPED: ProjectSource[] = [{ connectionId: 'c1', scopeId: 'team:t-eng' }]
  await openPr({
    ...described(BODY),
    '/v1/sources/connections': [acme],
    '/v1/projects/p1/sources': MAPPED,
    '/v1/projects/p1/sources/linear/items': { items: [issue('ENG-1'), issue('ENG-42', { title: 'Fix login' })], failures: [] },
    [LOOKUP]: { items: [issue('ENG-42', { title: 'Fix login' })], failures: [] },
  })
  fireEvent.click(await screen.findByText('Fix login'))
  const list = await screen.findByRole('list', { name: 'Linear issues' })
  await waitFor(() => expect(within(list).getAllByRole('listitem').map((row) => row.hasAttribute('data-selected'))).toEqual([false, true]))
})

test('without a Linear connection, the issues show by identifier, ask to connect Linear, and open at Linear', async () => {
  const fake = await openPr({ ...described(BODY), [LINKS]: [] })
  const fold = await waitFor(() => {
    const found = section('Linked issues')
    expect(found).not.toBeNull()
    return found!
  })
  expect(within(fold).getByText("Connect Linear to see these issues' titles.")).toBeTruthy()
  expect(within(fold).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['ENG-42', 'ENG-7'])
  expect(fake.calls.some((c) => c.path === '/v1/sources/linear/lookup')).toBe(false)

  fireEvent.click(within(fold).getByRole('button', { name: 'Connect Linear' }))
  expect(await screen.findByRole('dialog', { name: 'Settings' })).toBeTruthy()
})

test('a pull request that links no issues has no Linked issues section', async () => {
  const fake = await openPr({ ...described('Just a refactor. https://example.com/issue/ENG-1'), '/v1/sources/connections': [acme], [LINKS]: [] })
  await waitFor(() => expect(fake.calls.some((c) => c.path === LINKS)).toBe(true))
  expect(section('Linked issues')).toBeNull()
  expect(fake.calls.some((c) => c.path === '/v1/sources/linear/lookup')).toBe(false)
})

test('a link made while the pull request is open joins the list', async () => {
  const fake = await openPr({
    '/v1/sources/connections': [acme],
    [LINKS]: [],
    [LOOKUP]: { items: [issue('ENG-5', { title: 'Linked later' })], failures: [] },
  })
  await waitFor(() => expect(fake.calls.some((c) => c.path === LINKS)).toBe(true))
  expect(section('Linked issues')).toBeNull()
  fake.emit('sources:links', { worktreeId: 'feature', links: [link('ENG-5', 'Linked later')] })
  await waitFor(() => expect(section('Linked issues')).not.toBeNull())
  expect(await within(section('Linked issues')!).findByTitle('In Progress')).toBeTruthy()
})

test('an issue both linked and in the description is listed once', async () => {
  await openPr({
    ...described('Fixes https://linear.app/acme/issue/ENG-3/picked'),
    '/v1/sources/connections': [acme],
    [LINKS]: [link('ENG-3', 'Picked by hand')],
    [LOOKUP]: { items: [issue('ENG-3', { title: 'Picked by hand' })], failures: [] },
  })
  const fold = await waitFor(() => {
    const found = section('Linked issues')
    expect(found).not.toBeNull()
    return found!
  })
  await within(fold).findByTitle('In Progress')
  expect(within(fold).getAllByRole('listitem')).toHaveLength(1)
})

test('the issues are looked up again on window focus, at most every thirty seconds', async () => {
  const now = vi.spyOn(Date, 'now')
  const lookup = vi.fn((): SourceItemList => ({ items: [issue('ENG-7')], failures: [] }))
  await openPr({ ...described(BODY), '/v1/sources/connections': [acme], [LINKS]: [], [LOOKUP]: lookup })
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1))
  window.dispatchEvent(new Event('focus'))
  now.mockReturnValue(Date.now() + 31_000)
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2))
})
