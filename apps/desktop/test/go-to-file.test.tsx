import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { EditorFiles } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { E, list, listing, mountShell, read, worktree } from './editor-support.tsx'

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

const FILES = `${E}/files`
const routes = {
  [FILES]: { files: ['README.md', 'src/app.ts', 'src/client/App.tsx', 'docs/apple.md'] } satisfies EditorFiles,
  [list('')]: listing(['docs', true], ['src', true], ['README.md']),
  [read('README.md')]: { text: '# Alpha\n' },
  [read('src/client/App.tsx')]: { text: 'export const App = () => null\n' },
  [read('src/app.ts')]: { text: 'export const app = 1\n' },
}

const mount = (given: Record<string, unknown> = routes) => mountShell(given, { app: true })

async function goToFile() {
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'p', metaKey: true })
  return screen.findByRole('dialog', { name: 'Command palette' })
}

const input = () => screen.getByRole('combobox', { name: 'Command' })
const rows = () => within(screen.getByRole('listbox', { name: 'Results' })).queryAllByRole('option')
const pathOf = (row: HTMLElement) => [row.querySelector('.g-palette-hint')?.textContent, row.querySelector('.g-palette-title')!.textContent].filter(Boolean).join('/')
const paths = () => rows().map(pathOf)
const selected = () => paths()[rows().findIndex((row) => row.getAttribute('aria-selected') === 'true')]
const closed = () => expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()
const type = (text: string) => fireEvent.input(input(), { target: { value: text } })
const key = (name: string) => fireEvent.keyDown(input(), { key: name })
const listings = (calls: Array<{ path: string }>) => calls.filter((call) => call.path === FILES)

test('⌘P opens the palette at Go to file, listing the worktree files in their own order, the filename first and its folder after it', async () => {
  mount()
  await goToFile()
  expect(input().getAttribute('placeholder')).toBe('Go to file…')
  await waitFor(() => expect(paths()).toEqual(['README.md', 'src/app.ts', 'src/client/App.tsx', 'docs/apple.md']))
  const app = rows()[2]!
  expect(app.querySelector('.g-palette-title')!.textContent).toBe('App.tsx')
  expect(app.querySelector('.g-palette-hint')!.textContent).toBe('src/client')
  expect(rows()[0]!.querySelector('.g-palette-hint')).toBeNull()
  expect(selected()).toBe('README.md')
  expect(screen.queryByRole('dialog', { name: 'Go to file' })).toBeNull()
})

test('⌘P from the native menu opens the palette at Go to file', async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  mount()
  await waitFor(() => expect(menu.handler).not.toBeNull())
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  menu.handler!({ payload: 'go-to-file' })
  await screen.findByRole('dialog', { name: 'Command palette' })
  await waitFor(() => expect(rows()).toHaveLength(4))
})

test('Go to file… at the root of ⌘K opens the same frame, and Escape steps back to the root', async () => {
  mount()
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  await screen.findByRole('dialog', { name: 'Command palette' })
  fireEvent.input(input(), { target: { value: 'go to file' } })
  const entry = within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option')[0]!
  expect(entry.querySelector('.g-palette-title')!.textContent).toBe('Go to file…')
  expect(entry.querySelector('.g-kbd')!.textContent).toBe('⌘P')
  key('Enter')
  await waitFor(() => expect(paths()).toHaveLength(4))
  key('Escape')
  expect(within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option').length).toBeGreaterThan(0)
  key('Escape')
  closed()
})

test('typing fuzzy-matches the whole path, best matches first, without listing the files again', async () => {
  const fake = mount()
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(4))
  type('app')
  await waitFor(() => expect(paths()).toEqual(['src/app.ts', 'src/client/App.tsx', 'docs/apple.md']))
  type('clapp')
  await waitFor(() => expect(paths()).toEqual(['src/client/App.tsx']))
  type('zzz')
  await waitFor(() => expect(rows()).toEqual([]))
  expect(screen.getByText('No matches.')).toBeTruthy()
  expect(listings(fake.calls)).toHaveLength(1)
})

test('at most 100 files are listed', async () => {
  mount({ ...routes, [FILES]: { files: Array.from({ length: 250 }, (_, i) => `src/file${i}.ts`) } })
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(100))
  expect(paths()[0]).toBe('src/file0.ts')
  type('file1')
  await waitFor(() => expect(paths()[0]).toBe('src/file1.ts'))
  expect(rows()).toHaveLength(100)
})

test('Enter opens the highlighted file as a preview tab in the Editor', async () => {
  mount()
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(4))
  type('app')
  await waitFor(() => expect(rows()).toHaveLength(3))
  key('ArrowDown')
  expect(selected()).toBe('src/client/App.tsx')
  key('ArrowUp')
  key('ArrowUp')
  expect(selected()).toBe('docs/apple.md')
  key('ArrowDown')
  key('ArrowDown')
  key('Enter')
  await waitFor(closed)
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of src/client/App.tsx' })).toBeTruthy())
  expect(codeEditor().text()).toBe('export const App = () => null\n')
  const tab = within(screen.getByRole('tablist', { name: 'Open files' })).getByRole('tab', { name: 'App.tsx' })
  expect(tab.hasAttribute('data-preview')).toBe(true)
})

test('a picked file replaces the preview tab of an Editor already open', async () => {
  mount()
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.click(screen.getByTitle('Editor'))
  fireEvent.click(await screen.findByRole('treeitem', { name: 'README.md' }))
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of README.md' })).toBeTruthy())
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(4))
  fireEvent.click(rows()[1]!)
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of src/app.ts' })).toBeTruthy())
  const tabs = within(screen.getByRole('tablist', { name: 'Open files' })).getAllByRole('tab')
  expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual(['app.ts'])
})

test('Escape twice closes it without opening anything, and opening it again lists the files afresh', async () => {
  const fake = mount()
  await goToFile()
  await waitFor(() => expect(rows()).toHaveLength(4))
  key('Escape')
  key('Escape')
  closed()
  expect(screen.queryByRole('tablist', { name: 'Open files' })).toBeNull()
  await goToFile()
  await waitFor(() => expect(listings(fake.calls)).toHaveLength(2))
  expect(input().getAttribute('value') ?? (input() as HTMLInputElement).value).toBe('')
})

test('a listing that fails says why', async () => {
  mount({ ...routes, [FILES]: new ApiError(500, 'files_failed', "Couldn't list this worktree's files.") })
  await goToFile()
  expect((await screen.findByRole('alert')).textContent).toBe("Couldn't list this worktree's files.")
})

test('⌘P does nothing for an archived worktree, and the palette offers neither Go to file nor Find in files', async () => {
  mount({ '/v1/worktrees': [{ ...worktree, archivedAt: 1 }] })
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'p', metaKey: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  closed()
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  await screen.findByRole('dialog', { name: 'Command palette' })
  const titles = within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option').map((row) => row.querySelector('.g-palette-title')!.textContent)
  expect(titles).not.toContain('Go to file…')
  expect(titles).not.toContain('Find in files…')
})
