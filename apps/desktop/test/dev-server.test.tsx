import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { DEFAULT_DEV_SERVER_SETTINGS, type DevServerSettings, type DevServerStatus } from '@gouda/plugin-terminal/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

vi.mock('@gouda/plugin-terminal/client/XtermPane.tsx', () => ({
  XtermPane: (props: { url: string }) => <div data-testid="xterm">{props.url}</div>,
  xtermOptions: () => ({}),
}))

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/feature', isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const SETTINGS = '/v1/projects/p1/dev-server/settings'
const STATUS = '/v1/worktrees/w1/dev-server'
const stopped: DevServerStatus = { worktreeId: 'w1', state: 'stopped', url: null, port: null, terminalId: null, exitCode: null, error: null, tail: null }
const ready: DevServerStatus = { ...stopped, state: 'ready', url: 'http://127.0.0.1:41234', port: 41234, terminalId: 't7' }

function mount(routes: Record<string, unknown> = {}) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/projects/p1/icon-suggestion': { path: null },
    '/v1/projects/p1/database/settings': { urlCommand: '', schemaSource: 'live', schemaScript: '', schemaFile: '', schemaNotes: '' },
    '/v1/dev-server/configured': ['p1'],
    [SETTINGS]: DEFAULT_DEV_SERVER_SETTINGS,
    [STATUS]: stopped,
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const find = <T,>(query: () => T | null | undefined) =>
  waitFor(() => {
    const found = query()
    expect(found).toBeTruthy()
    return found!
  })
const tool = () => document.querySelector<HTMLButtonElement>('.tool[title="Dev server"]')
const row = () => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === 'feature')
const posts = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'POST' && c.path.startsWith(STATUS)).map((c) => c.path.slice(STATUS.length))

async function openTool(fake: ReturnType<typeof fakeApi>) {
  fireEvent.click(await find(row))
  fireEvent.click(await find(tool))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'GET', path: STATUS }))
}

async function openSettings() {
  fireEvent.contextMenu(await find(() => document.querySelector<HTMLElement>('.project-tile')))
  fireEvent.click(await screen.findByText('Project settings…'))
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'Dev server' }))
}

test('the Dev server tool shows only for a project with a command', async () => {
  const fake = mount({ '/v1/dev-server/configured': [] })
  fireEvent.click(await find(row))
  await waitFor(() => expect(document.querySelector('.tool[title="Agent"]')).toBeTruthy())
  expect(tool()).toBeNull()

  fake.emit('dev-server:configured', ['p1'])
  await waitFor(() => expect(tool()).not.toBeNull())
  fake.emit('dev-server:configured', [])
  await waitFor(() => expect(tool()).toBeNull())
})

const pill = () => document.querySelector<HTMLButtonElement>('.dev-server-pill')

test('the header shows the server’s state for a project with a command, opens the Dev server tool, and starts or restarts it', async () => {
  const fake = mount({ '/v1/dev-server/configured': [], [`POST ${STATUS}/start`]: { ...ready, state: 'starting' } })
  fireEvent.click(await find(row))
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  expect(pill()).toBeNull()

  fake.emit('dev-server:configured', ['p1'])
  expect((await find(pill)).textContent).toBe('devstopped')
  fireEvent.click(await screen.findByLabelText('Start'))
  await waitFor(() => expect(pill()!.textContent).toBe('devstarting…'))
  expect(posts(fake)).toEqual(['/start'])
  expect(pill()!.querySelector('.g-status-dot')!.getAttribute('data-tone')).toBe('warn')

  fake.emit('dev-server:changed', ready)
  await waitFor(() => expect(pill()!.textContent).toBe('devrunning'))
  expect(document.querySelector('.g-pill')!.getAttribute('title')).toBe('http://127.0.0.1:41234')
  fireEvent.click(screen.getByLabelText('Restart'))
  await waitFor(() => expect(posts(fake)).toEqual(['/start', '/restart']))

  fireEvent.click(pill()!)
  await find(() => document.querySelector('.dev-server-head'))
  expect(tool()!.getAttribute('aria-pressed')).toBe('true')
  fake.emit('dev-server:configured', [])
  await waitFor(() => expect(pill()).toBeNull())
})

test('a stopped server offers Start, and shows the state and URL as it comes up', async () => {
  const fake = mount({ [`POST ${STATUS}/start`]: { ...stopped, state: 'starting', port: 41234, url: 'http://127.0.0.1:41234', terminalId: 't7' } })
  await openTool(fake)
  expect(await screen.findByText('Dev server stopped')).toBeTruthy()
  expect(screen.getByText('open in browser').closest('button')!.disabled).toBe(true)
  expect(screen.getByText('logs').closest('button')!.disabled).toBe(true)

  fireEvent.click(screen.getByText('start'))
  await waitFor(() => expect(posts(fake)).toEqual(['/start']))
  expect(await screen.findByText('Starting…')).toBeTruthy()
  expect(screen.getByText('open in browser').closest('button')!.disabled).toBe(true)

  fake.emit('dev-server:changed', ready)
  expect(await screen.findByText('Running')).toBeTruthy()
  expect(screen.getByText('http://127.0.0.1:41234')).toBeTruthy()
  expect(document.querySelector('.dev-server-head .g-status-dot')!.getAttribute('data-tone')).toBe('ok')
  fake.emit('dev-server:changed', { ...ready, worktreeId: 'w2', state: 'failed' })
  expect(screen.getByText('Running')).toBeTruthy()
})

test('Open in browser opens the URL and adopts the server; Stop and Restart ask the service', async () => {
  const opened = vi.fn()
  vi.stubGlobal('open', opened)
  const fake = mount({ [STATUS]: ready })
  await openTool(fake)

  fireEvent.click(await screen.findByText('open in browser'))
  expect(opened).toHaveBeenCalledWith('http://127.0.0.1:41234', '_blank', 'noopener')
  fireEvent.click(screen.getByText('restart'))
  fireEvent.click(screen.getByText('stop'))
  await waitFor(() => expect(posts(fake)).toEqual(['/adopt', '/restart', '/stop']))
})

test('a failure shows why, with the end of the server’s output', async () => {
  const fake = mount({ [STATUS]: { ...stopped, state: 'failed', exitCode: 3, terminalId: 't7', error: 'The dev server exited with code 3 before it was ready.', tail: 'Error: config is broken' } })
  await openTool(fake)

  expect(await screen.findByText('The dev server exited with code 3 before it was ready.')).toBeTruthy()
  expect(document.querySelector('.dev-server-tail')!.textContent).toBe('Error: config is broken')
  expect(screen.getByText('Failed')).toBeTruthy()
  expect(screen.getByText('start')).toBeTruthy()
})

test('Logs attaches a terminal to the server’s own, and adopts the server', async () => {
  const fake = mount({ [STATUS]: ready })
  await openTool(fake)

  fireEvent.click(await screen.findByText('logs'))
  expect((await screen.findByTestId('xterm')).textContent).toBe('ws://fake/v1/terminals/t7/stream')
  await waitFor(() => expect(posts(fake)).toEqual(['/adopt']))
  fake.emit('dev-server:changed', { ...ready, terminalId: 't8' })
  await waitFor(() => expect(screen.getByTestId('xterm').textContent).toBe('ws://fake/v1/terminals/t8/stream'))
  fireEvent.click(screen.getByText('logs'))
  await waitFor(() => expect(screen.queryByTestId('xterm')).toBeNull())
})

test('A refused start says why', async () => {
  const fake = mount({ [`POST ${STATUS}/start`]: new ApiError(409, 'no_dev_server', 'This project has no dev server command. Set one in Project settings.') })
  await openTool(fake)

  fireEvent.click(await screen.findByText('start'))
  expect(await screen.findByText('This project has no dev server command. Set one in Project settings.')).toBeTruthy()
})

test('Project settings edits the dev server, sending only what changed', async () => {
  const stored: DevServerSettings = { ...DEFAULT_DEV_SERVER_SETTINGS, command: 'pnpm dev', readyPath: '/health' }
  const fake = mount({ [SETTINGS]: stored, [`PATCH ${SETTINGS}`]: { ...stored, urlMode: 'fixed', url: 'http://localhost:3000', readyTimeoutSeconds: 90 } })
  await openSettings()
  const command = await screen.findByPlaceholderText('pnpm dev') as HTMLInputElement
  await waitFor(() => expect(command.value).toBe('pnpm dev'))
  expect(screen.getByText('--port {port} --strictPort')).toBeTruthy()
  expect((screen.getAllByPlaceholderText('/') as HTMLInputElement[]).map((input) => input.value)).toEqual(['', '/health'])
  expect(screen.queryByPlaceholderText('http://localhost:3000')).toBeNull()

  fireEvent.click(screen.getByText('fixed'))
  fireEvent.input(await screen.findByPlaceholderText('http://localhost:3000'), { target: { value: 'http://localhost:3000' } })
  fireEvent.input(document.querySelector('input[type="number"]')!, { target: { value: '90' } })
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: SETTINGS, body: { urlMode: 'fixed', url: 'http://localhost:3000', readyTimeoutSeconds: 90 } }))
  await waitFor(() => expect(document.querySelector('[role="dialog"], .g-dialog')).toBeNull())
})

test('Project settings can take the URL from a command', async () => {
  const stored: DevServerSettings = { ...DEFAULT_DEV_SERVER_SETTINGS, command: 'pnpm dev' }
  const fake = mount({ [SETTINGS]: stored, [`PATCH ${SETTINGS}`]: { ...stored, urlMode: 'command', urlCommand: 'bin/dev-url' } })
  await openSettings()
  await waitFor(() => expect((screen.getByPlaceholderText('pnpm dev') as HTMLInputElement).value).toBe('pnpm dev'))
  fireEvent.click(screen.getByText('a command'))
  expect(screen.getByText(/The last line it prints is the URL/)).toBeTruthy()
  fireEvent.input(screen.getByPlaceholderText('echo https://$(basename $PWD).app.test'), { target: { value: 'bin/dev-url' } })
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: SETTINGS, body: { urlMode: 'command', urlCommand: 'bin/dev-url' } }))
})

test('a refused setting keeps Project settings open and says why', async () => {
  const fake = mount({ [`PATCH ${SETTINGS}`]: new ApiError(400, 'invalid_setting', 'A fixed URL starts with http:// or https://.') })
  await openSettings()
  fireEvent.input(await screen.findByPlaceholderText('pnpm dev'), { target: { value: 'pnpm dev' } })
  fireEvent.click(screen.getByText('save'))

  expect(await screen.findByText('A fixed URL starts with http:// or https://.')).toBeTruthy()
  expect(fake.calls.filter((c) => c.method === 'PATCH' && c.path === SETTINGS)).toEqual([{ method: 'PATCH', path: SETTINGS, body: { command: 'pnpm dev' } }])
  expect(document.querySelector('[role="dialog"], .g-dialog')).toBeTruthy()
})
