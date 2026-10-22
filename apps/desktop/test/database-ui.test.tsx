import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DatabaseColumn, DatabaseCompletions, DatabaseQueryResult, DatabaseRows, DatabaseTable } from '@gouda/plugin-database/contract.ts'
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
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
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

function mount(options: { available?: Record<string, boolean>; app?: boolean; scratch?: string } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree('w1', 'feature'), worktree('w2', 'other')],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/database/available': options.available ?? { w1: true, w2: false },
    'POST /v1/worktrees/w1/database/connect': { database: 'shop_dev' },
    '/v1/worktrees/w1/database/tables': TABLES,
    '/v1/worktrees/w1/database/rows?schema=public&name=users': USERS,
    '/v1/worktrees/w1/database/scratch': { sql: options.scratch ?? '' },
    '/v1/worktrees/w1/database/queries': [],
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
const footer = () => document.querySelector('.database-footer')?.textContent
const sql = () => codeEditor(document, 'SQL query')
const SELECTED: DatabaseQueryResult = { columns: ['id', 'email'], rows: [['1', 'ada@example.com'], ['2', null]], rowCount: 2, command: 'SELECT', truncated: false, ms: 34 }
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
  fake.routes['POST /v1/worktrees/w1/database/connect'] = new ApiError(422, 'database_unreachable', 'Nothing is answering at 127.0.0.1:5432 (from .env).', {
    host: '127.0.0.1', port: 5432, source: 'env-file', detail: 'connect ECONNREFUSED 127.0.0.1:5432',
  })
  await open(fake)
  await waitFor(() => expect(badge()!.textContent).toBe('Not connected'))
  expect(await screen.findByText("Can't reach the database")).toBeTruthy()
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
  fake.routes['POST /v1/worktrees/w1/database/query'] = { columns: [], rows: [], rowCount: 3, command: 'UPDATE', truncated: false, ms: 5 } satisfies DatabaseQueryResult
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText("UPDATE users SET nickname = 'x'")
  sql().press('Enter')
  await waitFor(() => expect(footer()).toBe('UPDATE · 3 affected · 5ms'))
  expect(sql().text()).toBe("UPDATE users SET nickname = 'x'")
})

test('a capped result says there were more rows, and how many when Postgres counted them', async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/query'] = { ...SELECTED, rowCount: null, command: '', truncated: true, ms: 1200 }
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText('SELECT * FROM numbers')
  fireEvent.click(screen.getByTitle('Run query ⌘↵'))
  await waitFor(() => expect(footer()).toBe('First 2 rows · 1,200ms'))
  fake.routes['POST /v1/worktrees/w1/database/query'] = { ...SELECTED, rowCount: 620, truncated: true, ms: 1200 }
  sql().setText('CREATE TEMP TABLE n AS SELECT 1; SELECT * FROM numbers')
  fireEvent.click(screen.getByTitle('Run query ⌘↵'))
  await waitFor(() => expect(footer()).toBe('SELECT · 2 of 620 rows · 1,200ms'))
})

test("a query's rows open read-only, pointing at the table list", async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/query'] = SELECTED
  fireEvent.click(await screen.findByText('users', { selector: '.database-table' }))
  expect(await screen.findByText('Add row')).toBeTruthy()
  sql().setText('SELECT id, email FROM users')
  fireEvent.click(screen.getByTitle('Run query ⌘↵'))
  await waitFor(() => expect(footer()).toBe('SELECT · 2 rows · 34ms'))
  expect(screen.queryByText('Add row')).toBeNull()
  expect(document.querySelector('.database-table[data-selected]')).toBeNull()
  fireEvent.click(document.querySelectorAll<HTMLElement>('.database-grid tbody tr')[0]!)
  expect(document.querySelector('.database-row')!.textContent).toContain('To edit a row, open its table from the list.')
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
  fake.routes['/v1/worktrees/w1/database/columns?schema=billing&name=invoices'] = [{ name: 'id', dataType: 'integer', nullable: false, primaryKey: true }] satisfies DatabaseColumn[]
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

const COMPLETIONS: DatabaseCompletions = {
  items: [
    { label: 'id', kind: 'column', detail: 'integer · users' },
    { label: 'email', kind: 'column', detail: 'text · users' },
  ],
}
const completionPopup = () => [...document.querySelectorAll('.cm-tooltip-autocomplete li')].map((li) => li.querySelector('.cm-completionLabel')?.textContent)
const completionRequests = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.path === '/v1/worktrees/w1/database/completions').map((c) => c.body)

test("typing '.' in the SQL editor offers the service's completions, and taking one replaces only the name after the dot", async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/completions'] = COMPLETIONS
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText('SELECT \nFROM users u')
  sql().type('u.', 7)
  await waitFor(() => expect(completionPopup()).toEqual(['id', 'email']))
  expect(completionRequests(fake)).toEqual([{ text: 'SELECT u.\nFROM users u', position: { line: 1, column: 10 } }])
  expect(document.querySelector('.cm-tooltip-autocomplete .cm-completionDetail')?.textContent).toBe('integer · users')
  // CodeMirror ignores Enter for a moment after the list opens, so a keystroke already on its way doesn't take an item.
  await new Promise((resolve) => setTimeout(resolve, 100))
  fireEvent.keyDown(sql().view.contentDOM, { key: 'Enter' })
  expect(sql().text()).toBe('SELECT u.id\nFROM users u')
})

test('⌘Space asks for completions where nothing was typed', async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/completions'] = COMPLETIONS
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText('SELECT ')
  sql().select(7)
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(completionRequests(fake)).toEqual([])
  sql().press(' ')
  await waitFor(() => expect(completionPopup()).toEqual(['id', 'email']))
  expect(completionRequests(fake)).toEqual([{ text: 'SELECT ', position: { line: 1, column: 8 } }])
})

test('a completions request that fails leaves the editor without a popup or an error', async () => {
  const fake = await open()
  fake.routes['POST /v1/worktrees/w1/database/completions'] = new ApiError(500, 'internal', 'boom')
  await waitFor(() => expect(badge()!.textContent).toBe('shop_dev'))
  sql().setText('SELECT ')
  sql().type('u.')
  await waitFor(() => expect(completionRequests(fake)).toHaveLength(1))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(completionPopup()).toEqual([])
  expect(screen.queryByRole('alert')).toBeNull()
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
  fireEvent.click(within(panel()!).getByText('Save'))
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
  fireEvent.click(within(panel()!).getByText('Save'))
  await Promise.resolve()
  expect(writes(fake)).toEqual([])
})

test("a refused edit shows Postgres's reason and keeps the draft", async () => {
  const fake = await openUsers()
  fake.routes['POST /v1/worktrees/w1/database/update'] = new ApiError(422, 'database_error', 'value too long for type character varying(5)')
  fireEvent.click(gridRow(0))
  await waitFor(() => expect(panel()).toBeTruthy())
  type('email', 'a-much-longer-address@example.com')
  fireEvent.click(within(panel()!).getByText('Save'))
  expect((await screen.findByRole('alert')).textContent).toContain('value too long')
  expect(fields()[1]!.value).toBe('a-much-longer-address@example.com')
  expect(document.querySelectorAll('.database-grid tbody tr')).toHaveLength(2)
})

test('a save that fails part way reloads the grid to what the database has, and says why', async () => {
  const fake = await openUsers()
  const post = fake.api.post
  fake.api.post = async <T,>(path: string, body?: unknown) => {
    if (path.endsWith('/update') && (body as { column: string }).column === 'email') throw new ApiError(422, 'database_error', 'value too long for type character varying(5)')
    return post<T>(path, body)
  }
  fireEvent.click(gridRow(1))
  await waitFor(() => expect(panel()).toBeTruthy())
  type('id', '20')
  type('email', 'a-much-longer-address@example.com')
  fake.routes['/v1/worktrees/w1/database/rows?schema=public&name=users'] = { ...USERS, rows: [USERS.rows[0], ['20', 'bob@example.com', 'NULL']] }
  fireEvent.click(within(panel()!).getByText('Save'))
  expect((await screen.findByRole('alert')).textContent).toContain('value too long')
  await waitFor(() => expect(gridRow(1).textContent).toContain('20'))
  expect(gridRow(1).hasAttribute('data-selected')).toBe(true)
  expect(fields().map((f) => f.value)).toEqual(['20', 'bob@example.com', 'NULL'])
})

test("a table that fails to open says why and leaves the open table selected, so Add row still targets it", async () => {
  const fake = await openUsers()
  fake.routes['/v1/worktrees/w1/database/rows?schema=public&name=accounts'] = new ApiError(422, 'database_error', 'permission denied for table accounts')
  fireEvent.click(screen.getByText('accounts', { selector: '.database-table' }))
  expect((await screen.findByRole('alert')).textContent).toContain('permission denied')
  expect(document.querySelector('.database-table[data-selected]')!.textContent).toBe('users')
  fireEvent.click(screen.getByText('Add row'))
  await waitFor(() => expect(panel()!.querySelector('.database-heading')!.textContent).toBe('New row in users'))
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
  fireEvent.click(within(panel()!).getByText('Save'))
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
  expect(within(panel()!).queryByText('Save')).toBeNull()
  expect(screen.queryByText('Delete')).toBeNull()
})
