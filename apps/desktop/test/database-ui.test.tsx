import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DatabaseColumn, DatabaseRows, DatabaseTable } from '@gouda/plugin-database/contract.ts'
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
const USER_COLUMNS: DatabaseColumn[] = [
  { name: 'id', dataType: 'integer', nullable: false, primaryKey: true },
  { name: 'email', dataType: 'text', nullable: false, primaryKey: false },
  { name: 'nickname', dataType: 'text', nullable: true, primaryKey: false },
]

function mount(options: { available?: Record<string, boolean>; app?: boolean } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree('w1', 'feature'), worktree('w2', 'other')],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    '/v1/database/available': options.available ?? { w1: true, w2: false },
    'POST /v1/worktrees/w1/database/connect': { database: 'shop_dev' },
    '/v1/worktrees/w1/database/tables': TABLES,
    '/v1/worktrees/w1/database/rows?schema=public&name=users': USERS,
    '/v1/worktrees/w1/database/columns?schema=public&name=users': USER_COLUMNS,
    '/v1/worktrees/w1/database/rows?schema=public&name=accounts': { columns: ['name'], rows: [['acme']], total: 1 },
    '/v1/worktrees/w1/database/columns?schema=public&name=accounts': [{ name: 'name', dataType: 'text', nullable: true, primaryKey: false }],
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

const panel = () => document.querySelector<HTMLElement>('.database-row')
const gridRow = (i: number) => document.querySelectorAll<HTMLElement>('.database-grid tbody tr')[i]!
const fields = () =>
  [...panel()!.querySelectorAll<HTMLElement>('.database-row-field')].map((f) => ({
    label: f.querySelector('.g-label')?.textContent,
    hint: f.querySelector('.g-field-hint')?.textContent,
    value: f.querySelector('textarea')!.value,
    disabled: f.querySelector('textarea')!.disabled,
    isNull: f.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked,
  }))
const field = (name: string) => [...panel()!.querySelectorAll<HTMLElement>('.database-row-field')].find((f) => f.querySelector('.g-label')?.textContent === name)!
const type = (name: string, value: string) => fireEvent.input(field(name).querySelector('textarea')!, { target: { value } })
const toggleNull = (name: string) => fireEvent.click(field(name).querySelector('input[type="checkbox"]')!)
const writes = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => /database\/(update|insert|delete)$/.test(c.path))

async function openUsers() {
  const fake = await open()
  fireEvent.click(await screen.findByText('users', { selector: '.database-table' }))
  await screen.findByText('2 of 1,204 rows')
  return fake
}

test('clicking a row opens it with a field per column, its type, and Set to NULL for nullable columns', async () => {
  await openUsers()
  fireEvent.click(gridRow(0))
  await waitFor(() => expect(panel()).toBeTruthy())
  expect(panel()!.querySelector('.database-heading')!.textContent).toBe('Row in users')
  expect(gridRow(0).hasAttribute('data-selected')).toBe(true)
  expect(fields()).toEqual([
    { label: 'id', hint: 'integer · Primary key', value: '1', disabled: false, isNull: undefined },
    { label: 'email', hint: 'text', value: 'ada@example.com', disabled: false, isNull: undefined },
    { label: 'nickname', hint: 'text', value: '', disabled: true, isNull: true },
  ])
  fireEvent.click(gridRow(1))
  await waitFor(() => expect(fields()[1]!.value).toBe('bob@example.com'))
  expect(fields()[2]).toMatchObject({ value: 'NULL', isNull: false })
  fireEvent.click(screen.getByTitle('Close row'))
  expect(panel()).toBeNull()
})

test('Save sends one update per changed column keyed by primary key, then reloads and keeps the row open', async () => {
  const fake = await openUsers()
  fireEvent.click(gridRow(1))
  await waitFor(() => expect(panel()).toBeTruthy())
  type('email', 'bobby@example.com')
  toggleNull('nickname')
  type('id', '20')
  fake.routes['/v1/worktrees/w1/database/rows?schema=public&name=users'] = { ...USERS, rows: [USERS.rows[0], ['20', 'bobby@example.com', null]] }
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() => expect(gridRow(1).textContent).toContain('bobby@example.com'))
  const table = { schema: 'public', name: 'users' }
  expect(writes(fake).map((c) => c.body)).toEqual([
    { ...table, column: 'id', value: '20', key: { id: '2' } },
    { ...table, column: 'email', value: 'bobby@example.com', key: { id: '20' } },
    { ...table, column: 'nickname', value: null, key: { id: '20' } },
  ])
  expect(fields().map((f) => f.value)).toEqual(['20', 'bobby@example.com', ''])
  expect(gridRow(1).hasAttribute('data-selected')).toBe(true)
})

test('Save with nothing changed sends nothing', async () => {
  const fake = await openUsers()
  fireEvent.click(gridRow(0))
  await waitFor(() => expect(panel()).toBeTruthy())
  type('email', 'other@example.com')
  type('email', 'ada@example.com')
  fireEvent.click(screen.getByText('Save'))
  await Promise.resolve()
  expect(writes(fake)).toEqual([])
})

test("a refused edit shows Postgres's reason and keeps the draft", async () => {
  const fake = await openUsers()
  fake.routes['POST /v1/worktrees/w1/database/update'] = new ApiError(422, 'database_error', 'value too long for type character varying(5)')
  fireEvent.click(gridRow(0))
  await waitFor(() => expect(panel()).toBeTruthy())
  type('email', 'a-much-longer-address@example.com')
  fireEvent.click(screen.getByText('Save'))
  expect((await screen.findByRole('alert')).textContent).toContain('value too long')
  expect(fields()[1]!.value).toBe('a-much-longer-address@example.com')
  expect(document.querySelectorAll('.database-grid tbody tr')).toHaveLength(2)
})

test('Add row starts every column NULL and inserts only the columns given a value', async () => {
  const fake = await openUsers()
  fireEvent.click(gridRow(0))
  fireEvent.click(screen.getByText('Add row'))
  await waitFor(() => expect(panel()!.querySelector('.database-heading')!.textContent).toBe('New row in users'))
  expect(gridRow(0).hasAttribute('data-selected')).toBe(false)
  expect(fields().map((f) => [f.label, f.disabled, f.isNull])).toEqual([['id', true, true], ['email', true, true], ['nickname', true, true]])
  expect(screen.queryByText('Delete')).toBeNull()
  toggleNull('email')
  type('email', 'cy@example.com')
  fake.routes['/v1/worktrees/w1/database/rows?schema=public&name=users'] = { ...USERS, rows: [...USERS.rows, ['3', 'cy@example.com', null]], total: 1205 }
  fireEvent.click(screen.getByText('Save'))
  await screen.findByText('3 of 1,205 rows')
  expect(writes(fake).map((c) => c.body)).toEqual([{ schema: 'public', name: 'users', values: { email: 'cy@example.com' } }])
  expect(panel()).toBeNull()
})

test('Delete asks "Delete row?" before deleting by primary key, then closes the row', async () => {
  const fake = await openUsers()
  fireEvent.click(gridRow(1))
  await waitFor(() => expect(panel()).toBeTruthy())
  fireEvent.click(screen.getByText('Delete'))
  expect(writes(fake)).toEqual([])
  fake.routes['/v1/worktrees/w1/database/rows?schema=public&name=users'] = { ...USERS, rows: [USERS.rows[0]], total: 1203 }
  fireEvent.click(screen.getByText('Delete row?'))
  await screen.findByText('1 of 1,203 rows')
  expect(writes(fake).map((c) => [c.path, c.body])).toEqual([['/v1/worktrees/w1/database/delete', { schema: 'public', name: 'users', key: { id: '2' } }]])
  expect(panel()).toBeNull()
})

test("a table without a primary key shows its rows read-only and says why, with no Add row", async () => {
  await open()
  fireEvent.click(await screen.findByText('accounts', { selector: '.database-table' }))
  await screen.findByText('1 of 1 rows')
  expect(screen.queryByText('Add row')).toBeNull()
  fireEvent.click(gridRow(0))
  await waitFor(() => expect(panel()).toBeTruthy())
  expect(panel()!.textContent).toContain("This table has no primary key, so its rows can't be edited here.")
  expect(fields()).toEqual([{ label: 'name', hint: 'text', value: 'acme', disabled: true, isNull: undefined }])
  expect(screen.queryByText('Save')).toBeNull()
  expect(screen.queryByText('Delete')).toBeNull()
})
