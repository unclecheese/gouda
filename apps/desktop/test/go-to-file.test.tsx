import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { EditorFiles, EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

const menu = vi.hoisted(() => ({ handler: null as ((event: { payload: string }) => void) | null }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (_channel: string, handler: (event: { payload: string }) => void) => {
    menu.handler = handler
    return () => {}
  },
}))

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  menu.handler = null
})
afterEach(() => {
  cleanup()
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

const E = '/v1/worktrees/w1/editor'
const FILES = `${E}/files`
const list = (path: string) => `${E}/list?path=${encodeURIComponent(path)}`
const read = (path: string) => `${E}/read?path=${encodeURIComponent(path)}`
const listing = (...entries: Array<[string, boolean?]>): EditorListing => ({ entries: entries.map(([name, dir]) => ({ name, dir: dir ?? false })) })

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const routes = {
  [FILES]: { files: ['README.md', 'src/app.ts', 'src/client/App.tsx', 'docs/apple.md'] } satisfies EditorFiles,
  [list('')]: listing(['docs', true], ['src', true], ['README.md']),
  [read('README.md')]: { text: '# Alpha\n' },
  [read('src/client/App.tsx')]: { text: 'export const App = () => null\n' },
  [read('src/app.ts')]: { text: 'export const app = 1\n' },
}

function mount(given: Record<string, unknown> = routes) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    '/v1/worktrees/w1/notes': [], '/v1/projects/p1/notes': [], '/v1/notes': [],
    ...given,
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  return fake
}

async function goToFile() {
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'p', metaKey: true })
  return screen.findByRole('dialog', { name: 'Go to file' })
}

const input = () => screen.getByRole('combobox', { name: 'Go to file' })
const rows = () => within(screen.getByRole('listbox', { name: 'Files' })).queryAllByRole('option')
const paths = () => rows().map((row) => row.getAttribute('title'))
const selected = () => rows().find((row) => row.getAttribute('aria-selected') === 'true')?.getAttribute('title')
const type = (text: string) => fireEvent.input(input(), { target: { value: text } })
const key = (name: string) => fireEvent.keyDown(input(), { key: name })
const listings = (calls: Array<{ path: string }>) => calls.filter((call) => call.path === FILES)

test('⌘P lists the worktree files in their own order, the filename first and its folder after it', async () => {
  mount()
  await goToFile()
  await waitFor(() => expect(paths()).toEqual(['README.md', 'src/app.ts', 'src/client/App.tsx', 'docs/apple.md']))
  const app = rows()[2]!
  expect(app.querySelector('.goto-name')!.textContent).toBe('App.tsx')
  expect(app.querySelector('.goto-dir')!.textContent).toBe('src/client')
  expect(rows()[0]!.querySelector('.goto-dir')).toBeNull()
  expect(selected()).toBe('README.md')
})

test('⌘P from the native menu opens Go to file', async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  mount()
  await waitFor(() => expect(menu.handler).not.toBeNull())
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  menu.handler!({ payload: 'go-to-file' })
  expect(await screen.findByRole('dialog', { name: 'Go to file' })).toBeTruthy()
})

test('typing fuzzy-matches the whole path, best matches first, without listing the files again', async () => {
  const fake = mount()
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(4))
  type('app')
  expect(paths()).toEqual(['src/app.ts', 'src/client/App.tsx', 'docs/apple.md'])
  type('clapp')
  expect(paths()).toEqual(['src/client/App.tsx'])
  type('zzz')
  expect(rows()).toEqual([])
  expect(screen.getByText('No matching files.')).toBeTruthy()
  expect(listings(fake.calls)).toHaveLength(1)
})

test('at most 100 files are listed', async () => {
  mount({ ...routes, [FILES]: { files: Array.from({ length: 250 }, (_, i) => `src/file${i}.ts`) } })
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(100))
  expect(paths()[0]).toBe('src/file0.ts')
  type('file1')
  expect(rows()).toHaveLength(100)
})

test('Enter opens the highlighted file as a preview tab in the Editor', async () => {
  mount()
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(4))
  type('app')
  key('ArrowDown')
  expect(selected()).toBe('src/client/App.tsx')
  key('ArrowUp')
  key('ArrowUp')
  expect(selected()).toBe('docs/apple.md')
  key('ArrowDown')
  key('ArrowDown')
  key('Enter')
  expect(screen.queryByRole('dialog', { name: 'Go to file' })).toBeNull()
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of src/client/App.tsx' })).toBeTruthy())
  expect(codeEditor().text()).toBe('export const App = () => null\n')
  const tab = within(screen.getByRole('tablist', { name: 'Open files' })).getByRole('tab', { name: 'App.tsx' })
  expect(tab.hasAttribute('data-preview')).toBe(true)
})

test('a picked file replaces the preview tab of an Editor already open', async () => {
  mount()
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.click(screen.getByTitle('Editor'))
  fireEvent.click(await screen.findByRole('button', { name: 'README.md' }))
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of README.md' })).toBeTruthy())
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(4))
  fireEvent.click(rows()[1]!)
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of src/app.ts' })).toBeTruthy())
  const tabs = within(screen.getByRole('tablist', { name: 'Open files' })).getAllByRole('tab')
  expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual(['app.ts'])
})

test('Escape closes it without opening anything, and opening it again lists the files afresh', async () => {
  const fake = mount()
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(4))
  key('Escape')
  expect(screen.queryByRole('dialog', { name: 'Go to file' })).toBeNull()
  expect(screen.queryByRole('tablist', { name: 'Open files' })).toBeNull()
  await goToFile()
  await waitFor(() => expect(listings(fake.calls)).toHaveLength(2))
  expect(input().getAttribute('value') ?? (input() as HTMLInputElement).value).toBe('')
})

test('a listing that fails says why', async () => {
  mount({ ...routes, [FILES]: new ApiError(500, 'files_failed', "Couldn't list this worktree's files.") })
  await goToFile()
  expect(await screen.findByText("Couldn't list the files: Couldn't list this worktree's files.")).toBeTruthy()
})

test('⌘P does nothing for an archived worktree', async () => {
  mount({ '/v1/worktrees': [{ ...worktree, archivedAt: 1 }] })
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'p', metaKey: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(screen.queryByRole('dialog', { name: 'Go to file' })).toBeNull()
})
