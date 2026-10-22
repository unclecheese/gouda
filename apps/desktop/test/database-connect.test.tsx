import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { DockerContainerSummary, DockerWorktreeSummary } from '@gouda/plugin-docker/contract.ts'
import { DEFAULT_DATABASE_SETTINGS } from '@gouda/plugin-database/contract.ts'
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
const session: Session = { id: 's1', worktreeId: 'w1', title: 'Session s1', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }
const container = (id: string, state: string, composeProject: string | null): DockerContainerSummary => ({
  id, name: id, image: 'postgres:16', state, status: state, createdAt: 0, ports: [], composeProject, composeService: composeProject ? 'db' : null, composeWorkingDir: null, labels: {},
})

const CONNECT = 'POST /v1/worktrees/w1/database/connect'
const UNREACHABLE = new ApiError(422, 'database_unreachable', 'Nothing is answering at localhost:5538 (from .env).', {
  host: 'localhost', port: 5538, source: 'env-file', detail: 'connect ECONNREFUSED ::1:5538',
})

function mount(refusal: unknown = UNREACHABLE, options: { summaries?: DockerWorktreeSummary[]; routes?: Record<string, unknown> } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree],
    '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [session], '/v1/sessions/s1/events': [], '/v1/sessions/s1/commands': [],
    '/v1/database/available': { w1: true },
    '/v1/docker/summaries': options.summaries ?? [],
    [CONNECT]: refusal,
    '/v1/worktrees/w1/database/tables': [],
    '/v1/worktrees/w1/database/scratch': { sql: 'SELECT 1;' },
    '/v1/worktrees/w1/database/queries': [],
    '/v1/projects/p1/icon-suggestion': { path: null },
    '/v1/projects/p1/database/settings': DEFAULT_DATABASE_SETTINGS,
    ...options.routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const row = () => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === 'feature')
const badge = () => document.querySelector('.database-toolbar .g-badge')?.textContent
const title = () => document.querySelector('.database .g-empty-title')?.textContent
const body = () => document.querySelector('.database .g-empty-body')?.textContent
const button = (name: string) => screen.queryByRole('button', { name }) as HTMLButtonElement | null
const actions = () => [...document.querySelectorAll('.database-empty-actions button')].map((b) => b.textContent)
const connects = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/worktrees/w1/database/connect').length

async function open(fake: ReturnType<typeof fakeApi>) {
  await waitFor(() => expect(row()).toBeTruthy())
  fireEvent.click(row()!)
  await waitFor(() => expect(document.querySelector('.tool[title="Database"]')).toBeTruthy())
  fireEvent.click(document.querySelector<HTMLButtonElement>('.tool[title="Database"]')!)
  await waitFor(() => expect(badge()).toBe('Not connected'))
  return fake
}

test("an unreachable database says so in plain words instead of the editor, with the driver's text behind Show details", async () => {
  await open(mount())
  expect(title()).toBe("Can't reach the database")
  expect(body()).toBe('Nothing is answering at localhost:5538 (from .env).')
  expect(actions()).toEqual(['Try again', 'Database settings', 'Ask Claude to start it'])
  expect(document.querySelector('.database-console')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(document.body.textContent).not.toContain('ECONNREFUSED')

  fireEvent.click(button('Show details')!)
  expect(document.querySelector('.database-empty-detail')?.textContent).toBe('connect ECONNREFUSED ::1:5538')
  fireEvent.click(button('Hide details')!)
  expect(document.querySelector('.database-empty-detail')).toBeNull()
})

test('while not connected, Run, Save and Generate stay disabled and Saved queries still opens', async () => {
  await open(mount())
  expect(button('Run')!.disabled).toBe(true)
  expect(button('Save')!.disabled).toBe(true)
  expect(button('Generate')!.disabled).toBe(true)
  fireEvent.click(button('Saved queries')!)
  expect(await screen.findByText('No saved queries. Use Save to keep the one in the editor.')).toBeTruthy()
})

test('Try again reconnects and brings back the editor', async () => {
  const fake = await open(mount())
  fake.routes[CONNECT] = { database: 'shop_dev' }
  fireEvent.click(button('Try again')!)
  await waitFor(() => expect(badge()).toBe('shop_dev'))
  expect(document.querySelector('.database-console')).toBeTruthy()
  expect(title()).toBe('Choose a table, or run a query')
  expect(button('Save')!.disabled).toBe(false)
})

test('the tool tries again when the window gets focus', async () => {
  const fake = await open(mount())
  expect(connects(fake)).toBe(1)
  fireEvent.focus(window)
  await waitFor(() => expect(connects(fake)).toBe(2))
  fake.routes[CONNECT] = { database: 'shop_dev' }
  fireEvent.focus(window)
  await waitFor(() => expect(badge()).toBe('shop_dev'))
  fireEvent.focus(window)
  expect(connects(fake)).toBe(3)
})

test('Start containers shows only while the worktree has stopped ones', async () => {
  const fake = await open(mount(UNREACHABLE, { summaries: [{ worktreeId: 'w1', running: 1, total: 1 }] }))
  expect(button('Start containers')).toBeNull()
  fake.emit('docker:summaries', [{ worktreeId: 'w1', running: 0, total: 1 }])
  await waitFor(() => expect(actions()).toEqual(['Try again', 'Start containers', 'Database settings', 'Ask Claude to start it']))
})

test('Start containers starts each stopped compose project and loose container, then connects', async () => {
  const fake = mount(UNREACHABLE, {
    summaries: [{ worktreeId: 'w1', running: 1, total: 4 }],
    routes: {
      '/v1/worktrees/w1/containers': [container('db-1', 'exited', 'shop'), container('cache-1', 'exited', 'shop'), container('web-1', 'running', 'site'), container('loose', 'exited', null)],
    },
  })
  await open(fake)
  fake.routes['POST /v1/docker/compose/action'] = () => {
    fake.routes[CONNECT] = { database: 'shop_dev' }
    return { ok: true }
  }
  fireEvent.click(button('Start containers')!)
  await waitFor(() => expect(badge()).toBe('shop_dev'))
  expect(fake.calls.filter((c) => c.path.startsWith('/v1/docker/') && c.method === 'POST')).toEqual([
    { method: 'POST', path: '/v1/docker/compose/action', body: { project: 'shop', action: 'start' } },
    { method: 'POST', path: '/v1/docker/containers/loose/action', body: { action: 'start' } },
  ])
})

test("containers starting elsewhere make the tool try again", async () => {
  const fake = await open(mount(UNREACHABLE, { summaries: [{ worktreeId: 'w1', running: 0, total: 1 }] }))
  fake.routes[CONNECT] = { database: 'shop_dev' }
  fake.emit('docker:summaries', [{ worktreeId: 'w1', running: 1, total: 1 }])
  await waitFor(() => expect(badge()).toBe('shop_dev'))
})

test('Database settings opens Project settings at the Database section', async () => {
  await open(mount())
  fireEvent.click(button('Database settings')!)
  await screen.findByRole('dialog', { name: 'Project settings' })
  const command = await screen.findByPlaceholderText('./scripts/db-url.sh')
  await waitFor(() => expect(document.activeElement).toBe(command))
})

test('Ask Claude to start it puts the request in the draft without sending it', async () => {
  const fake = await open(mount())
  fireEvent.click(button('Ask Claude to start it')!)
  const prompt = (await screen.findByRole('textbox', { name: 'Prompt' })) as HTMLTextAreaElement
  await waitFor(() => expect(prompt.value).toBe("The database at localhost:5538 isn't running. Start it. "))
  expect(fake.calls.some((c) => c.method === 'POST' && c.path.startsWith('/v1/sessions/'))).toBe(false)
})

test('a refused login names the user and source, with Try again and Database settings', async () => {
  await open(mount(new ApiError(422, 'database_auth', 'The database refused the login for app (from the environment).', {
    user: 'app', source: 'environment', detail: 'password authentication failed for user "app"',
  })))
  expect(title()).toBe('The database refused the login')
  expect(body()).toBe('It turned down the password or role for app (from the environment).')
  expect(actions()).toEqual(['Try again', 'Database settings'])
})

test('a missing database names it, with Try again and Ask Claude to create it', async () => {
  await open(mount(new ApiError(422, 'database_missing', "There's no database called app_dev (from the connection URL command).", {
    database: 'app_dev', source: 'command', detail: 'database "app_dev" does not exist',
  })))
  expect(title()).toBe("There's no database called app_dev")
  expect(body()).toContain('(from the connection URL command)')
  expect(actions()).toEqual(['Try again', 'Ask Claude to create it'])
  fireEvent.click(button('Ask Claude to create it')!)
  const prompt = (await screen.findByRole('textbox', { name: 'Prompt' })) as HTMLTextAreaElement
  await waitFor(() => expect(prompt.value).toBe("The database app_dev doesn't exist. Create it. "))
})

test('no database explains where the URL comes from, with Database settings', async () => {
  await open(mount(new ApiError(409, 'no_database', 'No database found.')))
  expect(title()).toBe('No database set up')
  expect(body()).toContain('connection URL command')
  expect(body()).toContain('DATABASE_URL')
  expect(actions()).toEqual(['Database settings'])
  expect(button('Show details')).toBeNull()
})

test("a URL that couldn't be worked out names its source, with Database settings", async () => {
  await open(mount(new ApiError(422, 'database_url_failed', "Couldn't work out the connection URL from the connection URL command.", {
    source: 'command', detail: 'The command exited with code 3.',
  })))
  expect(title()).toBe("Couldn't work out the connection URL")
  expect(body()).toBe('No usable postgres:// URL came from the connection URL command.')
  expect(actions()).toEqual(['Database settings'])
  fireEvent.click(button('Show details')!)
  expect(document.querySelector('.database-empty-detail')?.textContent).toBe('The command exited with code 3.')
})

test("any other failure keeps the driver's text out of the headline", async () => {
  await open(mount(new ApiError(422, 'database_error', "Couldn't connect to the database (from .env).", { source: 'env-file', detail: 'The server does not support SSL connections' })))
  expect(title()).toBe("Couldn't connect to the database")
  expect(document.querySelector('.database')!.textContent).not.toContain('SSL')
  expect(actions()).toEqual(['Try again', 'Database settings'])
})
