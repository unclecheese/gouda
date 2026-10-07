import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DatabaseRows, DatabaseTable } from '@gouda/plugin-database/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
})
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree = (id: string, name: string): Worktree => ({
  id, projectId: 'p1', name, branch: name, path: `/code/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
})
const TABLES: DatabaseTable[] = [
  { schema: 'billing', name: 'invoices' },
  { schema: 'public', name: 'accounts' },
  { schema: 'public', name: 'users' },
]
const USERS: DatabaseRows = { columns: ['id', 'email', 'nickname'], rows: [['1', 'ada@example.com', null], ['2', 'bob@example.com', 'NULL']], total: 1204 }

function mount(options: { available?: Record<string, boolean>; app?: boolean } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree('w1', 'feature'), worktree('w2', 'other')],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    '/v1/database/available': options.available ?? { w1: true, w2: false },
    'POST /v1/worktrees/w1/database/connect': { database: 'shop_dev' },
    '/v1/worktrees/w1/database/tables': TABLES,
    '/v1/worktrees/w1/database/rows?schema=public&name=users': USERS,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      {options.app ? <App /> : <AppProvider api={fake.api}><Shell /></AppProvider>}
    </StaticServiceProvider>
  ))
  return fake
}

const tool = () => document.querySelector<HTMLButtonElement>('.tool[title="Database"]')
const row = (name: string) => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === name)!
const badge = () => document.querySelector('.database-toolbar .g-badge')
const tableNames = () => [...document.querySelectorAll('.database-table')].map((t) => t.textContent)

async function open(fake = mount()) {
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  fireEvent.click(await waitFor(() => tool()!))
  return fake
}

test('the Database tool shows only for a worktree with a database, and gives way to the agent without one', async () => {
  const fake = mount({ available: {} })
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  expect(tool()).toBeNull()
  fake.emit('database:available', { w1: true, w2: false })
  fireEvent.click(await waitFor(() => tool()!))
  await waitFor(() => expect(tool()!.getAttribute('aria-pressed')).toBe('true'))
  fireEvent.click(row('other'))
  await waitFor(() => expect(tool()).toBeNull())
  expect(document.querySelector('.tool[title="Agent"]')!.getAttribute('aria-pressed')).toBe('true')
})

test('opening it connects, names the database, and lists public tables bare and the rest by schema', async () => {
  const fake = mount()
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('feature'))
  fireEvent.click(await waitFor(() => tool()!))
  expect(badge()!.textContent).toBe('Connecting…')
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/database/connect', body: undefined })
  await waitFor(() => expect(tableNames()).toEqual(['billing.invoices', 'accounts', 'users']))
  fireEvent.input(screen.getByPlaceholderText('Filter tables…'), { target: { value: 'BILL' } })
  expect(tableNames()).toEqual(['billing.invoices'])
  expect(screen.getByText('Choose a table')).toBeTruthy()
})

test("a failed connection says why, and Reconnect tries again", async () => {
  const fake = mount()
  fake.routes['POST /v1/worktrees/w1/database/connect'] = new ApiError(422, 'database_error', 'connect ECONNREFUSED 127.0.0.1:5432')
  await open(fake)
  await waitFor(() => expect(badge()!.textContent).toBe('Not connected'))
  expect((await screen.findByRole('alert')).textContent).toContain('connect ECONNREFUSED 127.0.0.1:5432')
  expect(tableNames()).toEqual([])
  fake.routes['POST /v1/worktrees/w1/database/connect'] = { database: 'shop_dev' }
  fireEvent.click(screen.getByTitle('Reconnect'))
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  await waitFor(() => expect(tableNames()).toHaveLength(3))
  expect(screen.queryByRole('alert')).toBeNull()
})

test('clicking a table shows its rows with the count, and NULL apart from the text "NULL"', async () => {
  await open()
  fireEvent.click(await screen.findByText('users', { selector: '.database-table' }))
  expect(await screen.findByText('2 of 1,204 rows')).toBeTruthy()
  expect([...document.querySelectorAll('.database-grid th')].map((th) => th.textContent)).toEqual(['id', 'email', 'nickname'])
  const cells = [...document.querySelectorAll('.database-grid tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => [td.textContent, td.hasAttribute('data-null')]))
  expect(cells).toEqual([
    [['1', false], ['ada@example.com', false], ['NULL', true]],
    [['2', false], ['bob@example.com', false], ['NULL', false]],
  ])
  expect(screen.getByText('users', { selector: '.database-table' }).hasAttribute('data-selected')).toBe(true)
})

test('leaving the tool closes the connection', async () => {
  const fake = await open()
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  fireEvent.click(screen.getByTitle('Agent'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/database/disconnect', body: undefined }))
})

test('⌘⇧J opens the Database tool when the worktree has a database', async () => {
  mount({ app: true })
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.click(row('other'))
  fireEvent.keyDown(window, { key: 'J', metaKey: true, shiftKey: true })
  expect(document.querySelector('.database')).toBeNull()
  fireEvent.click(row('feature'))
  expect(document.querySelector('.database')).toBeNull()
  fireEvent.keyDown(window, { key: 'j', metaKey: true, shiftKey: true })
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
})
