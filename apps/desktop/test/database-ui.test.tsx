import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DatabaseQueryResult, DatabaseRows, DatabaseTable } from '@gouda/plugin-database/contract.ts'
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

function mount(options: { available?: Record<string, boolean>; app?: boolean; scratch?: string } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree('w1', 'feature'), worktree('w2', 'other')],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    '/v1/database/available': options.available ?? { w1: true, w2: false },
    'POST /v1/worktrees/w1/database/connect': { database: 'shop_dev' },
    '/v1/worktrees/w1/database/tables': TABLES,
    '/v1/worktrees/w1/database/rows?schema=public&name=users': USERS,
    '/v1/worktrees/w1/database/scratch': { sql: options.scratch ?? '' },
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
const footer = () => document.querySelector('.database-footer')?.textContent
const sql = () => codeEditor(document, 'SQL query')
const SELECTED: DatabaseQueryResult = { columns: ['id', 'email'], rows: [['1', 'ada@example.com'], ['2', null]], rowCount: 2, command: 'SELECT', ms: 34 }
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
  expect(screen.getByText('Choose a table, or run a query')).toBeTruthy()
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

test("the SQL editor holds the worktree's scratch query and saves edits back to it", async () => {
  const fake = await open(mount({ scratch: 'SELECT 1;' }))
  await waitFor(() => expect(sql().text()).toBe('SELECT 1;'))
  sql().type(' -- more', 9)
  sql().save()
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PUT', path: '/v1/worktrees/w1/database/scratch', body: { sql: 'SELECT 1; -- more' } }))
})

test('a scratch query the service refuses stays in the editor, saying why', async () => {
  const fake = await open()
  fake.routes['PUT /v1/worktrees/w1/database/scratch'] = new ApiError(413, 'scratch_too_large', 'The query is over 2 MiB, so it was not saved.')
  await waitFor(() => sql())
  sql().type('SELECT 2;')
  sql().save()
  expect((await screen.findByRole('alert')).textContent).toContain('The query is over 2 MiB, so it was not saved.')
  expect(sql().text()).toBe('SELECT 2;')
})

test('Run saves and runs the SQL, showing the grid and a footer with the command, count and time', async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/query'] = SELECTED
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText('  SELECT id, email FROM users;\n')
  fireEvent.click(screen.getByTitle('Run query ⌘↵'))
  await waitFor(() => expect(footer()).toBe('SELECT · 2 rows · 34ms'))
  const writes = fake.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.path, c.body])
  expect(writes.slice(-2)).toEqual([
    ['PUT', '/v1/worktrees/w1/database/scratch', { sql: '  SELECT id, email FROM users;\n' }],
    ['POST', '/v1/worktrees/w1/database/query', { sql: 'SELECT id, email FROM users;' }],
  ])
  expect([...document.querySelectorAll('.database-grid th')].map((th) => th.textContent)).toEqual(['id', 'email'])
  expect([...document.querySelectorAll('.database-grid td[data-null]')]).toHaveLength(1)
})

test('⌘↵ runs from the editor, and a write reports how many rows it affected', async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/query'] = { columns: [], rows: [], rowCount: 3, command: 'UPDATE', ms: 5 } satisfies DatabaseQueryResult
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText("UPDATE users SET nickname = 'x'")
  sql().press('Enter')
  await waitFor(() => expect(footer()).toBe('UPDATE · 3 affected · 5ms'))
  expect(sql().text()).toBe("UPDATE users SET nickname = 'x'")
})

test('a capped result says how many rows Postgres found', async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/query'] = { ...SELECTED, rowCount: 620, ms: 1200 }
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText('SELECT * FROM numbers')
  fireEvent.click(screen.getByTitle('Run query ⌘↵'))
  await waitFor(() => expect(footer()).toBe('SELECT · 2 of 620 rows · 1,200ms'))
})

test('a failed query shows its error in a banner and keeps the last result', async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/query'] = SELECTED
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText('SELECT id, email FROM users')
  fireEvent.click(screen.getByTitle('Run query ⌘↵'))
  await waitFor(() => expect(footer()).toBe('SELECT · 2 rows · 34ms'))
  fake.routes['POST /v1/worktrees/w1/database/query'] = new ApiError(422, 'database_error', 'relation "nowhere" does not exist')
  sql().setText('SELECT * FROM nowhere')
  fireEvent.click(screen.getByTitle('Run query ⌘↵'))
  expect((await screen.findByRole('alert')).textContent).toContain('relation "nowhere" does not exist')
  expect(footer()).toBe('SELECT · 2 rows · 34ms')
  expect(document.querySelectorAll('.database-grid tbody tr')).toHaveLength(2)
  fake.routes['POST /v1/worktrees/w1/database/query'] = SELECTED
  fireEvent.click(screen.getByTitle('Run query ⌘↵'))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})

test('clicking a table writes its SELECT into the editor', async () => {
  const fake = await open(mount({ scratch: 'SELECT 1;' }))
  fake.routes['/v1/worktrees/w1/database/rows?schema=billing&name=invoices'] = { columns: ['id'], rows: [], total: 0 } satisfies DatabaseRows
  await waitFor(() => expect(sql().text()).toBe('SELECT 1;'))
  fireEvent.click(await screen.findByText('users', { selector: '.database-table' }))
  await waitFor(() => expect(sql().text()).toBe('SELECT * FROM "public"."users" LIMIT 500;'))
  fireEvent.click(screen.getByText('billing.invoices', { selector: '.database-table' }))
  await waitFor(() => expect(sql().text()).toBe('SELECT * FROM "billing"."invoices" LIMIT 500;'))
})

test('a table click leaves the editor alone when its text changed while the rows loaded', async () => {
  const fake = mount({ scratch: 'SELECT 1;' })
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const get = fake.api.get
  fake.api.get = async <T,>(path: string) => {
    if (path.includes('/rows?')) await gate
    return get<T>(path)
  }
  await open(fake)
  await waitFor(() => expect(sql().text()).toBe('SELECT 1;'))
  fireEvent.click(await screen.findByText('users', { selector: '.database-table' }))
  sql().type(' -- mine', 9)
  release()
  expect(await screen.findByText('2 of 1,204 rows')).toBeTruthy()
  expect(sql().text()).toBe('SELECT 1; -- mine')
})

test('DDL refreshes the table list for its worktree only', async () => {
  const fake = await open()
  await waitFor(() => expect(tableNames()).toHaveLength(3))
  fake.routes['/v1/worktrees/w1/database/tables'] = [...TABLES, { schema: 'public', name: 'orders' }]
  fake.emit('database:schema-changed', { worktreeId: 'w2' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(tableNames()).toHaveLength(3)
  fake.emit('database:schema-changed', { worktreeId: 'w1' })
  await waitFor(() => expect(tableNames()).toEqual(['billing.invoices', 'accounts', 'users', 'orders']))
})
