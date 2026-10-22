import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DatabaseGenerated, DatabaseSavedQuery } from '@gouda/plugin-database/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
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
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/feature', isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const ORDERS: DatabaseSavedQuery = { id: 'q1', name: 'Recent paid orders', notes: 'Last 7 days', sql: 'SELECT * FROM orders WHERE paid', createdAt: 1, updatedAt: 1 }
const USERS: DatabaseSavedQuery = { id: 'q2', name: 'Active users', notes: '', sql: 'SELECT * FROM users WHERE active', createdAt: 2, updatedAt: 2 }
const GENERATE = '/v1/worktrees/w1/database/generate'

function mount(options: { queries?: DatabaseSavedQuery[]; scratch?: string } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/database/available': { w1: true },
    'POST /v1/worktrees/w1/database/connect': { database: 'shop_dev' },
    '/v1/worktrees/w1/database/tables': [],
    '/v1/worktrees/w1/database/scratch': { sql: options.scratch ?? 'SELECT 1;' },
    '/v1/worktrees/w1/database/queries': options.queries ?? [USERS, ORDERS],
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

async function open(fake = mount()) {
  const row = () => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === 'feature')
  await waitFor(() => expect(row()).toBeTruthy())
  fireEvent.click(row()!)
  await waitFor(() => expect(document.querySelector('.tool[title="Database"]')).toBeTruthy())
  fireEvent.click(document.querySelector<HTMLButtonElement>('.tool[title="Database"]')!)
  await waitFor(() => expect(sql().text()).toBe('SELECT 1;'))
  return fake
}

/** Holds the generate call open until `finish` answers it, or `fail` rejects it. */
function pending(fake: ReturnType<typeof fakeApi>) {
  let finish!: (result: DatabaseGenerated) => void
  let fail!: (error: Error) => void
  fake.routes[`POST ${GENERATE}`] = () => new Promise<DatabaseGenerated>((resolve, reject) => { finish = resolve; fail = reject })
  return { finish: (sql: string) => finish({ sql }), fail: (error: Error) => fail(error) }
}

const sql = () => codeEditor(document, 'SQL query')
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Generate SQL"]')
const promptInput = () => dialog()!.querySelector<HTMLTextAreaElement>('textarea[aria-label="What should the query return?"]')!
const buttons = () => [...dialog()!.querySelectorAll<HTMLButtonElement>('.g-dialog-footer .g-button')]
const submit = () => buttons().at(-1)!
const cancel = () => buttons()[0]!
const chips = () => [...dialog()!.querySelectorAll('.g-chip .g-chip-text')].map((chip) => chip.textContent)
const options = () => [...document.querySelectorAll('.g-picker-list [role="option"]')].map((o) => o.textContent)
const openGenerate = async () => {
  fireEvent.click(screen.getByText('Generate'))
  await waitFor(() => expect(dialog()).toBeTruthy())
}
const describe = (text: string) => fireEvent.input(promptInput(), { target: { value: text } })

test('Generate asks what the query should return, sends the chosen examples, and puts the SQL in the editor', async () => {
  const fake = await open()
  await openGenerate()
  expect(promptInput().placeholder).toBe("The 10 most recent orders, with each customer's email")
  expect(promptInput().maxLength).toBe(4000)
  expect(submit().textContent).toBe('Generate')
  expect(submit().disabled).toBe(true)
  describe('   ')
  expect(submit().disabled).toBe(true)

  fireEvent.click(screen.getByText('Add example…'))
  await waitFor(() => expect(options()).toEqual(['Active users', 'Recent paid orders — Last 7 days']))
  fireEvent.click(screen.getByText('Recent paid orders — Last 7 days'))
  fireEvent.click(screen.getByText('Add example…'))
  await waitFor(() => expect(options()).toEqual(['Active users']))
  fireEvent.click(screen.getByText('Active users'))
  expect(chips()).toEqual(['Recent paid orders', 'Active users'])
  fireEvent.click(screen.getByTitle('Remove Active users'))
  expect(chips()).toEqual(['Recent paid orders'])

  const call = pending(fake)
  describe('  The 10 most recent orders\n')
  fireEvent.click(submit())
  await waitFor(() => expect(submit().textContent).toBe('Generating…'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: GENERATE, body: { prompt: 'The 10 most recent orders', queryIds: ['q1'] } })
  call.finish('SELECT * FROM orders ORDER BY id DESC LIMIT 10;')
  await waitFor(() => expect(dialog()).toBeNull())
  expect(sql().text()).toBe('SELECT * FROM orders ORDER BY id DESC LIMIT 10;')
  expect(fake.calls.some((c) => c.path.endsWith('/database/query'))).toBe(false)
})

test("the dialog can't be dismissed while it generates", async () => {
  const fake = await open()
  await openGenerate()
  const call = pending(fake)
  describe('all orders')
  fireEvent.click(submit())
  await waitFor(() => expect(submit().textContent).toBe('Generating…'))
  expect(submit().disabled).toBe(true)
  expect(cancel().disabled).toBe(true)
  fireEvent.click(cancel())
  fireEvent.keyDown(promptInput(), { key: 'Escape' })
  fireEvent.click(dialog()!.querySelector<HTMLButtonElement>('[title="Close"]')!)
  fireEvent.mouseDown(document.querySelector('.g-overlay')!)
  expect(dialog()).toBeTruthy()
  call.finish('SELECT * FROM orders;')
  await waitFor(() => expect(dialog()).toBeNull())
})

test('Cancel closes it without generating, and no examples are sent when none are chosen', async () => {
  const fake = await open()
  await openGenerate()
  fireEvent.click(cancel())
  expect(dialog()).toBeNull()
  expect(fake.calls.some((c) => c.path === GENERATE)).toBe(false)

  await openGenerate()
  fake.routes[`POST ${GENERATE}`] = { sql: 'SELECT 2;' }
  describe('two')
  fireEvent.keyDown(promptInput(), { key: 'Enter', metaKey: true })
  await waitFor(() => expect(dialog()).toBeNull())
  expect(fake.calls).toContainEqual({ method: 'POST', path: GENERATE, body: { prompt: 'two' } })
  expect(sql().text()).toBe('SELECT 2;')
})

test('a query edited while generating is kept, and the dialog says to generate again', async () => {
  const fake = await open()
  await openGenerate()
  const call = pending(fake)
  describe('all orders')
  fireEvent.click(submit())
  await waitFor(() => expect(submit().textContent).toBe('Generating…'))
  sql().setText('SELECT mine;')
  call.finish('SELECT * FROM orders;')
  await waitFor(() => expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe('The query changed while generating. Generate again.'))
  expect(sql().text()).toBe('SELECT mine;')
  expect(promptInput().value).toBe('all orders')
  expect(submit().textContent).toBe('Generate')

  fake.routes[`POST ${GENERATE}`] = { sql: 'SELECT * FROM orders;' }
  fireEvent.click(submit())
  await waitFor(() => expect(dialog()).toBeNull())
  expect(sql().text()).toBe('SELECT * FROM orders;')
})

test("the service's reason shows in the dialog, which stays open", async () => {
  const fake = await open()
  await openGenerate()
  const call = pending(fake)
  describe('all orders')
  fireEvent.click(submit())
  call.fail(new ApiError(422, 'db_schema_unavailable', 'Not connected to the database.'))
  await waitFor(() => expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe('Not connected to the database.'))
  expect(sql().text()).toBe('SELECT 1;')
  expect(submit().disabled).toBe(false)
})

test('without saved queries there are no examples to choose', async () => {
  await open(mount({ queries: [] }))
  await openGenerate()
  expect(dialog()!.textContent).not.toContain('Example queries')
  expect(screen.queryByText('Add example…')).toBeNull()
})
