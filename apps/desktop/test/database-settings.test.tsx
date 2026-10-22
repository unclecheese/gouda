import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project } from '@gouda/protocol/domain.ts'
import { DEFAULT_DATABASE_SETTINGS, type DatabaseSettings } from '@gouda/plugin-database/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const SETTINGS = '/v1/projects/p1/database/settings'

function mount(settings: DatabaseSettings | Error = DEFAULT_DATABASE_SETTINGS, routes: Record<string, unknown> = {}) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/projects/p1/icon-suggestion': { path: null },
    [SETTINGS]: settings,
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

async function openSettings() {
  const tile = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.project-tile')
    expect(found).toBeTruthy()
    return found!
  })
  fireEvent.contextMenu(tile)
  fireEvent.click(await screen.findByText('Project settings…'))
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'Database' }))
}

const command = () => screen.getByPlaceholderText('./scripts/db-url.sh') as HTMLInputElement
const patches = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'PATCH' && c.path === SETTINGS)
const dialogOpen = () => !!document.querySelector('.g-dialog, [role="dialog"]')

test('Project settings shows the Database section with the stored settings', async () => {
  mount({ urlCommand: './bin/db-url', schemaSource: 'file', schemaScript: '', schemaFile: 'db/schema.sql', schemaNotes: 'orders.status: 0 pending' })
  await openSettings()
  await waitFor(() => expect(command().value).toBe('./bin/db-url'))
  expect(screen.getByText("Leave blank to use DATABASE_URL from the worktree's .env or the environment.")).toBeTruthy()
  expect((screen.getByPlaceholderText('db/schema.sql') as HTMLInputElement).value).toBe('db/schema.sql')
  expect(screen.queryByPlaceholderText('pg_dump --schema-only "$DATABASE_URL"')).toBeNull()
  expect((screen.getByLabelText('Schema notes') as HTMLTextAreaElement).value).toBe('orders.status: 0 pending')
})

test('saving sends only the database settings that changed, alongside the project', async () => {
  const fake = mount()
  await openSettings()
  await waitFor(() => expect(command()).toBeTruthy())
  fireEvent.input(command(), { target: { value: './bin/db-url' } })
  fireEvent.click(screen.getByText('script'))
  fireEvent.input(screen.getByPlaceholderText('pg_dump --schema-only "$DATABASE_URL"'), { target: { value: 'cat db/structure.sql' } })
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(dialogOpen()).toBe(false))
  expect(patches(fake)).toEqual([{ method: 'PATCH', path: SETTINGS, body: { urlCommand: './bin/db-url', schemaSource: 'script', schemaScript: 'cat db/structure.sql' } }])
  expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'PATCH', path: '/v1/projects/p1' }))
})

test('saving with the database settings untouched leaves them alone', async () => {
  const fake = mount()
  await openSettings()
  await waitFor(() => expect(command()).toBeTruthy())
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(dialogOpen()).toBe(false))
  expect(patches(fake)).toEqual([])
})

test('a refused save keeps the dialog open and says why', async () => {
  mount(DEFAULT_DATABASE_SETTINGS, { [`PATCH ${SETTINGS}`]: new ApiError(400, 'too_long', 'schemaNotes is longer than 8000 characters.') })
  await openSettings()
  await waitFor(() => expect(command()).toBeTruthy())
  fireEvent.input(screen.getByLabelText('Schema notes'), { target: { value: 'long' } })
  fireEvent.click(screen.getByText('save'))
  expect(await screen.findByText('schemaNotes is longer than 8000 characters.')).toBeTruthy()
  expect(dialogOpen()).toBe(true)
})

test('settings that fail to load say so, and the rest of the dialog still saves', async () => {
  const fake = mount(new ApiError(500, 'boom', 'The service is unavailable.'))
  await openSettings()
  expect(await screen.findByText('The service is unavailable.')).toBeTruthy()
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(dialogOpen()).toBe(false))
  expect(patches(fake)).toEqual([])
  expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'PATCH', path: '/v1/projects/p1' }))
})
