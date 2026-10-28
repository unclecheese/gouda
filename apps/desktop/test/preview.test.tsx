import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { DEFAULT_PREVIEW_SETTINGS, type PreviewHome, type PreviewHost, type PreviewState } from '@gouda/plugin-preview/contract.ts'
import { PreviewPane } from '@gouda/plugin-preview/client/PreviewPane.tsx'
import type { DevServerStatus } from '@gouda/plugin-terminal/contract.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

const previews = vi.hoisted(() => ({ host: null as unknown as PreviewHost }))
vi.mock('../src/state/preview.ts', () => ({
  tauriPreviews: new Proxy({}, { get: (_, name) => previews.host[name as keyof PreviewHost] }),
  PreviewSync: () => null,
}))

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Call = [string, ...unknown[]]

/** A host that previews http and https, with every call it was asked, and the state it would send. */
function fakeHost() {
  const calls: Call[] = []
  const states = new Map<string, PreviewState>()
  const handlers = new Set<(state: PreviewState) => void>()
  const emit = (state: Partial<PreviewState> & { key: string }) => {
    const next = { url: '', loading: false, canGoBack: false, canGoForward: false, ...states.get(state.key), ...state }
    states.set(next.key, next)
    for (const handler of handlers) handler(next)
  }
  const previews = (url: string) => /^https?:\/\/[^@]+$/.test(url)
  const host: PreviewHost = {
    async open(key, url) {
      calls.push(['open', key, url])
      if (!previews(url)) return false
      emit({ key, url: states.get(key)?.url || url })
      return true
    },
    async load(key, url) {
      calls.push(['load', key, url])
      if (!previews(url) || !states.has(key)) return false
      emit({ key, url })
      return true
    },
    bounds: async (key, rect) => void calls.push(['bounds', key, rect]),
    show: async (key) => void calls.push(['show', key]),
    hide: async (key) => void calls.push(['hide', key]),
    command: async (key, action) => (calls.push(['command', key, action]), true),
    close: async (key) => void calls.push(['close', key]),
    state: (key) => states.get(key),
    onState(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
  }
  return { host, calls, emit, last: () => calls.at(-1) }
}

function mountPane(host: PreviewHost, home: string | null = null) {
  const [current, setHome] = createSignal(home)
  const opened: string[] = []
  const errors: unknown[] = []
  const view = render(() => (
    <PreviewPane
      host={host}
      worktreeId="w1"
      home={current()}
      placeholder={() => <p>Nothing yet</p>}
      devtools
      onOpenExternal={(url) => opened.push(url)}
      onError={(error) => errors.push(error)}
    />
  ))
  return { ...view, setHome, opened, errors }
}

const address = () => screen.getByLabelText('Address') as HTMLInputElement
const type = (text: string) => {
  fireEvent.input(address(), { target: { value: text } })
  fireEvent.keyDown(address(), { key: 'Enter' })
}

/** The preview's own Home, not the projects rail's. */
const previewHome = () => screen.getAllByRole('button', { name: 'Home' }).find((button) => !button.closest('nav.rail'))!

test('the preview waits for a home, opens there and shows over the pane', async () => {
  const fake = fakeHost()
  const pane = mountPane(fake.host)
  expect(screen.getByText('Nothing yet')).toBeTruthy()
  expect(fake.calls.some(([call]) => call === 'open')).toBe(false)

  pane.setHome('http://127.0.0.1:41234')
  await waitFor(() => expect(fake.calls).toContainEqual(['show', 'w1']))
  expect(fake.calls).toContainEqual(['open', 'w1', 'http://127.0.0.1:41234'])
  expect(fake.calls.find(([call]) => call === 'bounds')).toBeTruthy()
  expect(screen.queryByText('Nothing yet')).toBeNull()
  expect(address().value).toBe('http://127.0.0.1:41234')

  pane.unmount()
  expect(fake.last()).toEqual(['hide', 'w1'])
})

test('back, forward, reload and stop follow what the preview says of its history and loading', async () => {
  const fake = fakeHost()
  mountPane(fake.host, 'http://localhost:3000/')
  await waitFor(() => expect(fake.calls).toContainEqual(['show', 'w1']))
  const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
  expect(button('Back').disabled).toBe(true)
  expect(button('Forward').disabled).toBe(true)

  fake.emit({ key: 'w1', url: 'http://localhost:3000/a', canGoBack: true })
  await waitFor(() => expect(button('Back').disabled).toBe(false))
  expect(address().value).toBe('http://localhost:3000/a')
  fireEvent.click(button('Back'))
  expect(fake.last()).toEqual(['command', 'w1', 'back'])

  fake.emit({ key: 'w2', canGoForward: true })
  expect(button('Forward').disabled).toBe(true)

  fireEvent.click(button('Reload'))
  expect(fake.last()).toEqual(['command', 'w1', 'reload'])
  fake.emit({ key: 'w1', loading: true })
  fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  expect(fake.last()).toEqual(['command', 'w1', 'stop'])
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull()

  fireEvent.click(button('Developer tools'))
  expect(fake.last()).toEqual(['command', 'w1', 'devtools'])
})

test('an address typed into the bar loads in the preview, and one it can’t preview says so without reaching it', async () => {
  const fake = fakeHost()
  const pane = mountPane(fake.host, 'http://localhost:3000/')
  await waitFor(() => expect(fake.calls).toContainEqual(['show', 'w1']))

  type('localhost:4000/admin')
  await waitFor(() => expect(fake.calls).toContainEqual(['load', 'w1', 'http://localhost:4000/admin']))
  expect(address().value).toBe('http://localhost:4000/admin')

  type('javascript:alert(1)')
  expect((await screen.findByRole('alert')).textContent).toContain('can’t preview “javascript:alert(1)”')
  expect(fake.calls.filter(([call, , url]) => (call === 'open' || call === 'load') && String(url).startsWith('javascript'))).toEqual([])

  fireEvent.keyDown(address(), { key: 'Escape' })
  expect(address().value).toBe('http://localhost:4000/admin')

  fireEvent.click(previewHome())
  await waitFor(() => expect(fake.last()).toEqual(['load', 'w1', 'http://localhost:3000/']))
  expect(screen.queryByRole('alert')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Open in browser' }))
  expect(pane.opened).toEqual(['http://localhost:3000/'])
})

test('with no home, an address typed into the bar opens the preview', async () => {
  const fake = fakeHost()
  mountPane(fake.host)
  type('example.com')
  await waitFor(() => expect(fake.calls).toContainEqual(['show', 'w1']))
  expect(fake.calls).toContainEqual(['open', 'w1', 'https://example.com/'])
  expect(screen.queryByText('Nothing yet')).toBeNull()
})

test('a preview already open comes back where it was, not at its home', async () => {
  const fake = fakeHost()
  fake.emit({ key: 'w1', url: 'http://localhost:3000/deep', canGoBack: true })
  mountPane(fake.host, 'http://localhost:3000/')
  expect(screen.queryByText('Nothing yet')).toBeNull()
  await waitFor(() => expect(fake.calls).toContainEqual(['show', 'w1']))
  expect(address().value).toBe('http://localhost:3000/deep')
  expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(false)
})

test('the preview hides while a menu or dialog overlaps it, and comes back when it closes', async () => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, toJSON: () => ({}) })
  const fake = fakeHost()
  mountPane(fake.host, 'http://localhost:3000/')
  await waitFor(() => expect(fake.last()).toEqual(['show', 'w1']))

  const menu = document.createElement('div')
  menu.className = 'g-menu'
  document.body.append(menu)
  await waitFor(() => expect(fake.last()).toEqual(['hide', 'w1']))

  const note = document.createElement('div')
  note.className = 'unrelated'
  document.body.append(note)
  menu.remove()
  await waitFor(() => expect(fake.last()).toEqual(['show', 'w1']))
  note.remove()
})

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/feature', isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const STATUS = '/v1/worktrees/w1/dev-server'
const HOME = '/v1/worktrees/w1/preview/home'
const SETTINGS = '/v1/projects/p1/preview/settings'
const stopped: DevServerStatus = { worktreeId: 'w1', state: 'stopped', url: null, port: null, terminalId: null, exitCode: null, error: null, tail: null }
const ready: DevServerStatus = { ...stopped, state: 'ready', url: 'http://127.0.0.1:41234', port: 41234, terminalId: 't7' }

function mountShell(routes: Record<string, unknown>) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/projects/p1/icon-suggestion': { path: null },
    '/v1/dev-server/configured': ['p1'],
    [STATUS]: stopped,
    [HOME]: { source: 'dev-server', url: null, error: null } satisfies PreviewHome,
    [SETTINGS]: DEFAULT_PREVIEW_SETTINGS,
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
const tool = () => document.querySelector<HTMLButtonElement>('.tool[title="Preview"]')
const openTool = async () => {
  fireEvent.click(await find(() => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === 'feature')))
  fireEvent.click(await find(tool))
}

test('the Preview tool is in the rail only in the desktop app', async () => {
  previews.host = fakeHost().host
  mountShell({})
  await waitFor(() => expect(document.querySelector('.tool[title="Agent"]')).toBeTruthy())
  expect(tool()).toBeNull()
})

test('the Preview tool opens the worktree’s dev server once it’s up, and offers to start a stopped one', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  const host = fakeHost()
  previews.host = host.host
  const fake = mountShell({})
  await openTool()

  expect(await screen.findByText('Dev server stopped')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'start' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${STATUS}/start`, body: undefined }))

  fake.emit('dev-server:changed', ready)
  await waitFor(() => expect(host.calls).toContainEqual(['open', 'w1', 'http://127.0.0.1:41234']))
  await waitFor(() => expect(host.calls).toContainEqual(['show', 'w1']))
  expect(fake.calls).toContainEqual({ method: 'POST', path: `${STATUS}/adopt`, body: undefined })
})

test('a project with no dev server previews whatever address is typed', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  previews.host = fakeHost().host
  mountShell({ '/v1/dev-server/configured': [] })
  await openTool()
  expect(await screen.findByText('Nothing to preview')).toBeTruthy()
  expect((previewHome() as HTMLButtonElement).disabled).toBe(true)
})

test('a project whose previews open at a URL opens it without a dev server', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  const host = fakeHost()
  previews.host = host.host
  mountShell({ '/v1/dev-server/configured': [], [HOME]: { source: 'url', url: 'http://localhost:8080/', error: null } })
  await openTool()
  await waitFor(() => expect(host.calls).toContainEqual(['show', 'w1']))
  expect(host.calls).toContainEqual(['open', 'w1', 'http://localhost:8080/'])
  expect((previewHome() as HTMLButtonElement).disabled).toBe(false)
})

test('a URL command that fails says why, and is asked again on request or when the project’s settings change', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  const host = fakeHost()
  previews.host = host.host
  const fake = mountShell({ [HOME]: { source: 'command', url: null, error: 'The command exited with code 3. no containers up' } })
  await openTool()
  expect(await screen.findByText('The command exited with code 3. no containers up')).toBeTruthy()

  fake.routes[HOME] = { source: 'command', url: 'http://127.0.0.1:4100/', error: null }
  fireEvent.click(screen.getByRole('button', { name: 'try again' }))
  await waitFor(() => expect(host.calls).toContainEqual(['open', 'w1', 'http://127.0.0.1:4100/']))

  const asked = () => fake.calls.filter((c) => c.path === HOME).length
  const before = asked()
  fake.emit('preview:settings-changed', { projectId: 'p2' })
  expect(asked()).toBe(before)
  fake.routes[HOME] = { source: 'command', url: 'http://127.0.0.1:4200/', error: null }
  fake.emit('preview:settings-changed', { projectId: 'p1' })
  await waitFor(() => expect(host.calls).toContainEqual(['open', 'w1', 'http://127.0.0.1:4200/']))
})

test('Project settings says where the project’s previews open', async () => {
  previews.host = fakeHost().host
  const fake = mountShell({})
  fireEvent.contextMenu(await find(() => document.querySelector<HTMLElement>('.project-tile')))
  fireEvent.click(await screen.findByText('Project settings…'))
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'Preview' }))
  const section = await screen.findByRole('region', { name: 'Preview' })
  await waitFor(() => expect(within(section).getByText("The dev server's URL, once it's running.")).toBeTruthy())

  fireEvent.click(within(section).getByText('command'))
  fireEvent.input(await within(section).findByPlaceholderText('./scripts/preview-url.sh'), { target: { value: './bin/preview-url' } })
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: SETTINGS, body: { source: 'command', command: './bin/preview-url' } }))
})
