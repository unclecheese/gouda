import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { SearchQuery, SearchResult } from '@gouda/plugin-editor/contract/search.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError, type RequestOptions } from '../src/api/client.ts'
import { useApp, type App as AppState } from '../src/state/app.tsx'
import { openInEditor } from '../src/state/editor.ts'
import { E, list, listing, mountShell, openTool, read } from './editor-support.tsx'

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
  vi.unstubAllGlobals()
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

const SEARCH = `POST ${E}/search`
const found: SearchResult = {
  truncated: false,
  files: [
    { path: 'src/a.ts', hits: [{ line: 1, matches: [{ col: 14, endCol: 20 }], preview: 'export const needle = 1' }, { line: 3, matches: [{ col: 9, endCol: 15 }, { col: 17, endCol: 23 }], preview: '    use(needle, needle)' }] },
    { path: 'README.md', hits: [{ line: 2, matches: [{ col: 3, endCol: 9 }], preview: 'a needle here' }] },
  ],
}

const files = {
  [list('')]: listing(['src', true], ['README.md']),
  [list('src')]: listing(['a.ts']),
  [read('README.md')]: { text: '# Alpha\na needle here\n' },
  [read('src/a.ts')]: { text: 'export const needle = 1\n\nuse(needle, needle)\n' },
  [SEARCH]: () => found,
}

let app: AppState
function Grab() {
  app = useApp()
  return null
}

const mount = (routes: Record<string, unknown> = {}, options: { app?: boolean } = {}) => mountShell({ ...files, ...routes }, { ...options, inside: Grab })

async function mountSearch(routes: Record<string, unknown> = {}, options: { app?: boolean } = {}) {
  const fake = mount(routes, options)
  await openTool('Editor')
  fireEvent.click(await screen.findByRole('tab', { name: 'Search' }))
  return fake
}

const box = () => screen.getByRole('searchbox', { name: 'Search in files' }) as HTMLInputElement
const type = (text: string) => fireEvent.input(box(), { target: { value: text } })
const searches = (calls: Array<{ method: string; path: string; body?: unknown }>) =>
  calls.filter((c) => c.method === 'POST' && c.path === `${E}/search`).map((c) => c.body as SearchQuery)
const status = () => screen.getByRole('region', { name: 'Search' }).querySelector('.editor-search-status')!.textContent

test('the Search tab sits beside Files, and both keep their state while the other shows', async () => {
  await mountSearch()
  expect(within(screen.getByRole('tablist', { name: 'Sidebar' })).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Files', 'Search'])
  expect(status()).toBe("Type to search this worktree's files.")
  type('needle')
  fireEvent.click(screen.getByRole('tab', { name: 'Files' }))
  fireEvent.click(within(screen.getByRole('region', { name: 'Files' })).getByRole('treeitem', { name: 'src' }))
  fireEvent.click(screen.getByRole('tab', { name: 'Search' }))
  expect(box().value).toBe('needle')
  fireEvent.click(screen.getByRole('tab', { name: 'Files' }))
  expect(within(screen.getByRole('region', { name: 'Files' })).getByRole('treeitem', { name: 'src' }).getAttribute('aria-expanded')).toBe('true')
})

test('typing searches once it pauses, then lists a row per matching line, with counts and every match marked', async () => {
  const fake = await mountSearch()
  type('n')
  type('nee')
  type('needle')
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(searches(fake.calls)).toEqual([])
  await waitFor(() => expect(searches(fake.calls)).toEqual([{ query: 'needle', opts: { caseSensitive: false, wholeWord: false, regex: false } }]))
  await waitFor(() => expect(status()).toBe('4 results in 2 files'))
  const group = screen.getByRole('group', { name: 'src/a.ts' })
  expect(group.querySelector('.g-badge')!.textContent).toBe('3')
  const hits = within(group).getAllByTitle(/^Open/)
  expect(hits.map((h) => h.textContent)).toEqual(['1export const needle = 1', '3use(needle, needle)'])
  expect([...hits[1]!.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['needle', 'needle'])
  expect(within(screen.getByRole('group', { name: 'README.md' })).getByText('1')).toBeTruthy()
})

test('the toggles search again straight away with their options', async () => {
  const fake = await mountSearch()
  type('needle')
  await waitFor(() => expect(searches(fake.calls)).toHaveLength(1))
  fireEvent.click(screen.getByRole('button', { name: 'Match case' }))
  expect(searches(fake.calls).at(-1)!.opts).toEqual({ caseSensitive: true, wholeWord: false, regex: false })
  fireEvent.click(screen.getByRole('button', { name: 'Whole word' }))
  fireEvent.click(screen.getByRole('button', { name: 'Use regular expression' }))
  expect(searches(fake.calls).at(-1)!.opts).toEqual({ caseSensitive: true, wholeWord: true, regex: true })
  expect(screen.getByRole('button', { name: 'Use regular expression' }).getAttribute('aria-pressed')).toBe('true')
})

test('a new query cancels the one in flight, whose results never show', async () => {
  const pending: Array<{ query: string; signal?: AbortSignal; resolve(result: SearchResult): void }> = []
  const fake = await mountSearch({
    [SEARCH]: (body: SearchQuery, options: RequestOptions) =>
      new Promise<SearchResult>((resolve) => pending.push({ query: body.query, signal: options.signal, resolve })),
  })
  type('old')
  await waitFor(() => expect(pending).toHaveLength(1))
  expect(status()).toBe('Searching…')
  type('needle')
  await waitFor(() => expect(pending).toHaveLength(2))
  expect(pending[0]!.signal!.aborted).toBe(true)
  expect(pending[1]!.signal!.aborted).toBe(false)
  pending[0]!.resolve({ truncated: false, files: [{ path: 'stale.ts', hits: [{ line: 1, matches: [{ col: 1, endCol: 4 }], preview: 'old' }] }] })
  pending[1]!.resolve(found)
  await waitFor(() => expect(status()).toBe('4 results in 2 files'))
  expect(screen.queryByRole('group', { name: 'stale.ts' })).toBeNull()
  expect(searches(fake.calls).map((s) => s.query)).toEqual(['old', 'needle'])
})

test('capped results say so, and a failed search shows why', async () => {
  const fake = await mountSearch({ [SEARCH]: () => ({ ...found, truncated: true }) })
  type('needle')
  expect(await screen.findByText('Showing the first results. Narrow your search to see more.')).toBeTruthy()
  fake.routes[SEARCH] = new ApiError(400, 'invalid_query', 'regex parse error: unclosed group')
  type('(')
  await waitFor(() => expect(status()).toBe('regex parse error: unclosed group'))
  expect(screen.queryByText('Showing the first results. Narrow your search to see more.')).toBeNull()
})

test('Copy file path puts the path on the clipboard', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  await mountSearch()
  type('needle')
  const group = await screen.findByRole('group', { name: 'README.md' })
  fireEvent.click(within(group).getByRole('button', { name: 'Copy file path' }))
  expect(writeText).toHaveBeenCalledWith('README.md')
})

test('clicking a hit opens its file with the cursor on that line', async () => {
  await mountSearch()
  type('needle')
  const group = await screen.findByRole('group', { name: 'src/a.ts' })
  fireEvent.click(within(group).getByTitle('Open src/a.ts at line 3'))
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of src/a.ts' })).toBeTruthy())
  await waitFor(() => expect(codeEditor().selection()).toEqual({ anchor: 25, head: 25 }))
  fireEvent.click(within(screen.getByRole('group', { name: 'README.md' })).getByTitle(/^Open/))
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of README.md' })).toBeTruthy())
  await waitFor(() => expect(codeEditor().selection().head).toBe(8))
})

test('an open-in-editor request switches to the Editor and reveals the line', async () => {
  mount()
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  openInEditor(app, { path: 'src/a.ts', line: 3 })
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of src/a.ts' })).toBeTruthy())
  expect(app.ui.tool).toBe('editor')
  await waitFor(() => expect(codeEditor().selection().head).toBe(25))
  openInEditor(app, { path: 'README.md' })
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of README.md' })).toBeTruthy())
  fireEvent.click(screen.getByTitle('Agent'))
  fireEvent.click(screen.getByTitle('Editor'))
  expect(app.editorRequests.for('w1')).toBeNull()
})

test('⌘⇧F opens the Editor on its Search tab with the box focused, from the native menu', async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  mount({}, { app: true })
  await waitFor(() => expect(menu.handler).not.toBeNull())
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  menu.handler!({ payload: 'find-in-files' })
  await waitFor(() => expect(document.activeElement).toBe(box()))
  expect(screen.getByRole('tab', { name: 'Search' }).getAttribute('aria-selected')).toBe('true')
})

test('⌘⇧F in a plain browser shows Search even when the Editor is already open on Files', async () => {
  mount({}, { app: true })
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'E', metaKey: true, shiftKey: true })
  await screen.findByRole('tab', { name: 'Files', selected: true })
  fireEvent.keyDown(window, { key: 'F', metaKey: true, shiftKey: true })
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Search' }).getAttribute('aria-selected')).toBe('true'))
  await waitFor(() => expect(document.activeElement).toBe(box()))
})

const palette = () => within(screen.getByRole('dialog', { name: 'Command palette' }))
const paletteType = (text: string) => fireEvent.input(palette().getByRole('combobox', { name: 'Command' }), { target: { value: text } })
const paletteKey = (name: string) => fireEvent.keyDown(palette().getByRole('combobox', { name: 'Command' }), { key: name })
const results = () => palette().getByRole('listbox', { name: 'Results' }).querySelectorAll('.g-palette-title')

async function findInFilesFrame() {
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  await screen.findByRole('dialog', { name: 'Command palette' })
  paletteType('find in files')
  const entry = palette().getAllByRole('option')[0]!
  expect(entry.querySelector('.g-palette-title')!.textContent).toBe('Find in files…')
  expect(entry.querySelector('.g-kbd')!.textContent).toBe('⌘⇧F')
  paletteKey('Enter')
  expect(palette().getByRole('combobox', { name: 'Command' }).getAttribute('placeholder')).toBe('Find in files…')
}

test('Find in files… in the palette runs the Editor search for the typed text', async () => {
  const fake = mount({}, { app: true })
  await findInFilesFrame()
  paletteType('needle')
  await waitFor(() => expect([...results()].map((title) => title.textContent)).toEqual(['Find "needle" in files']))
  paletteKey('Enter')
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull())
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Search' }).getAttribute('aria-selected')).toBe('true'))
  expect(box().value).toBe('needle')
  await waitFor(() => expect(searches(fake.calls)).toEqual([{ query: 'needle', opts: { caseSensitive: false, wholeWord: false, regex: false } }]))
  expect(await screen.findByRole('group', { name: 'src/a.ts' })).toBeTruthy()
  await waitFor(() => expect(document.activeElement).toBe(box()))
})

test('Find in files… with nothing typed shows the Editor search as it was left', async () => {
  const fake = await mountSearch({}, { app: true })
  type('needle')
  await waitFor(() => expect(searches(fake.calls)).toHaveLength(1))
  fireEvent.click(screen.getByRole('tab', { name: 'Files' }))
  await findInFilesFrame()
  await waitFor(() => expect([...results()].map((title) => title.textContent)).toEqual(['Open Search in the Editor']))
  paletteKey('Enter')
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Search' }).getAttribute('aria-selected')).toBe('true'))
  expect(box().value).toBe('needle')
  expect(searches(fake.calls)).toHaveLength(1)
})
