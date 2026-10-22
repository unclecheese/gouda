import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { DatabaseSavedQuery } from '@gouda/plugin-database/contract.ts'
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
const ORDERS: DatabaseSavedQuery = { id: 'q1', name: 'Recent paid orders', notes: 'Last 7 days\nExcludes refunds', sql: 'SELECT * FROM orders WHERE paid', createdAt: 1, updatedAt: 1 }
const USERS: DatabaseSavedQuery = { id: 'q2', name: 'Active users', notes: '', sql: 'SELECT * FROM users WHERE active', createdAt: 2, updatedAt: 2 }
const QUERIES = '/v1/worktrees/w1/database/queries'

function mount(options: { queries?: DatabaseSavedQuery[]; scratch?: string } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/database/available': { w1: true },
    'POST /v1/worktrees/w1/database/connect': { database: 'shop_dev' },
    '/v1/worktrees/w1/database/tables': [],
    '/v1/worktrees/w1/database/scratch': { sql: options.scratch ?? '' },
    [QUERIES]: options.queries ?? [USERS, ORDERS],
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
  await waitFor(() => sql())
  return fake
}

const sql = () => codeEditor(document, 'SQL query')
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Save query"]')
const nameInput = () => dialog()!.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
const notesInput = () => dialog()!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Notes"]')!
const submitButton = () => dialog()!.querySelector<HTMLButtonElement>('.g-dialog-footer .g-button[data-variant="filled"]')!
const openPicker = () => fireEvent.click(screen.getByText('Saved queries'))
const options = () => [...document.querySelectorAll('.g-picker-list [role="option"]')].map((o) => o.textContent)

test('Save opens a dialog with the SQL, and Enter in the name saves it to the project', async () => {
  const fake = await open()
  sql().setText('  SELECT count(*) FROM orders;\n')
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() => expect(dialog()).toBeTruthy())
  expect(nameInput().value).toBe('')
  expect(nameInput().maxLength).toBe(80)
  expect(notesInput().maxLength).toBe(2000)
  expect(dialog()!.querySelector('.database-save-sql')!.textContent).toBe('SELECT count(*) FROM orders;')
  expect(submitButton().textContent).toBe('Save')
  expect(submitButton().disabled).toBe(true)

  fireEvent.input(notesInput(), { target: { value: 'Every order ever' } })
  fireEvent.input(nameInput(), { target: { value: 'Order count' } })
  const saved: DatabaseSavedQuery = { id: 'q3', name: 'Order count', notes: 'Every order ever', sql: 'SELECT count(*) FROM orders;', createdAt: 3, updatedAt: 3 }
  fake.routes[`POST ${QUERIES}`] = saved
  fake.routes[QUERIES] = [USERS, saved, ORDERS]
  fireEvent.keyDown(nameInput(), { key: 'Enter' })
  await waitFor(() => expect(dialog()).toBeNull())
  expect(fake.calls).toContainEqual({ method: 'POST', path: QUERIES, body: { name: 'Order count', notes: 'Every order ever', sql: 'SELECT count(*) FROM orders;' } })
  expect(fake.calls.some((c) => c.path.endsWith('/database/query'))).toBe(false)
  openPicker()
  await waitFor(() => expect(options()).toEqual(['Active users', 'Order count — Every order ever', 'Recent paid orders — Last 7 days']))
})

test('Save does nothing while the editor is blank', async () => {
  await open()
  sql().setText('  \n')
  fireEvent.click(screen.getByText('Save'))
  expect(dialog()).toBeNull()
})

test('the button reads Overwrite for a name the project has, and Saving… while it saves', async () => {
  const fake = await open()
  let release!: () => void
  const post = fake.api.post
  fake.api.post = async <T,>(path: string, body?: unknown) => {
    if (path === QUERIES) await new Promise<void>((resolve) => (release = resolve))
    return post<T>(path, body)
  }
  sql().setText('SELECT 1')
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() => expect(dialog()).toBeTruthy())
  fireEvent.input(nameInput(), { target: { value: 'Active users' } })
  expect(submitButton().textContent).toBe('Overwrite')
  fireEvent.input(nameInput(), { target: { value: 'Active users 2' } })
  expect(submitButton().textContent).toBe('Save')
  fireEvent.input(nameInput(), { target: { value: ' Active users ' } })
  expect(submitButton().textContent).toBe('Overwrite')
  fireEvent.click(submitButton())
  await waitFor(() => expect(submitButton().textContent).toBe('Saving…'))
  expect(submitButton().disabled).toBe(true)
  fake.routes[`POST ${QUERIES}`] = { ...USERS, sql: 'SELECT 1', updatedAt: 3 }
  release()
  await waitFor(() => expect(dialog()).toBeNull())
})

test('a save the service refuses keeps the dialog open and says why', async () => {
  const fake = await open()
  fake.routes[`POST ${QUERIES}`] = new ApiError(400, 'too_long', 'The SQL is longer than 20000 characters.')
  sql().setText('SELECT 1')
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() => expect(dialog()).toBeTruthy())
  fireEvent.input(nameInput(), { target: { value: 'Big' } })
  fireEvent.click(submitButton())
  await waitFor(() => expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain('The SQL is longer than 20000 characters.'))
  expect(submitButton().textContent).toBe('Save')
  expect(nameInput().value).toBe('Big')
})

test('picking a saved query loads it into the editor without running it, and Save then offers to overwrite it', async () => {
  const fake = await open(mount({ scratch: 'SELECT 1;' }))
  await waitFor(() => expect(sql().text()).toBe('SELECT 1;'))
  openPicker()
  expect(screen.getByPlaceholderText('Filter saved queries…')).toBeTruthy()
  await waitFor(() => expect(options()).toEqual(['Active users', 'Recent paid orders — Last 7 days']))
  fireEvent.input(screen.getByPlaceholderText('Filter saved queries…'), { target: { value: 'refunds' } })
  expect(options()).toEqual(['Recent paid orders — Last 7 days'])
  fireEvent.click(screen.getByText('Recent paid orders — Last 7 days'))
  expect(sql().text()).toBe('SELECT * FROM orders WHERE paid')
  expect(fake.calls.some((c) => c.path.endsWith('/database/query'))).toBe(false)

  sql().type(' AND total > 100', sql().text().length)
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() => expect(dialog()).toBeTruthy())
  expect(nameInput().value).toBe('Recent paid orders')
  expect(notesInput().value).toBe('Last 7 days\nExcludes refunds')
  expect(submitButton().textContent).toBe('Overwrite')
  expect(dialog()!.querySelector('.database-save-sql')!.textContent).toBe('SELECT * FROM orders WHERE paid AND total > 100')
})

test('the picker says how to save a first query when there are none', async () => {
  await open(mount({ queries: [] }))
  openPicker()
  expect(await screen.findByText('No saved queries. Use Save to keep the one in the editor.')).toBeTruthy()
})

test('deleting a saved query from the picker removes it and forgets it was loaded', async () => {
  const fake = await open()
  openPicker()
  await waitFor(() => expect(options()).toHaveLength(2))
  fireEvent.click(screen.getByText('Recent paid orders — Last 7 days'))
  openPicker()
  fake.routes[QUERIES] = [USERS]
  fireEvent.click(screen.getAllByTitle('Delete saved query')[1]!)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${QUERIES}/q1` }))
  await waitFor(() => expect(options()).toEqual(['Active users']))
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() => expect(dialog()).toBeTruthy())
  expect(nameInput().value).toBe('')
})

test("the list follows the project's saved queries as other worktrees change them", async () => {
  const fake = await open()
  openPicker()
  await waitFor(() => expect(options()).toHaveLength(2))
  fake.routes[QUERIES] = [USERS]
  fake.emit('database:saved-queries-changed', { projectId: 'p2' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(options()).toHaveLength(2)
  fake.emit('database:saved-queries-changed', { projectId: 'p1' })
  await waitFor(() => expect(options()).toEqual(['Active users']))
})
