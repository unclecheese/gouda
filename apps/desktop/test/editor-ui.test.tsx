import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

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
  vi.useRealTimers()
  cleanup()
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

const E = '/v1/worktrees/w1/editor'
const list = (path: string) => `${E}/list?path=${encodeURIComponent(path)}`
const read = (path: string) => `${E}/read?path=${encodeURIComponent(path)}`
const listing = (...entries: Array<[string, boolean?]>): EditorListing => ({ entries: entries.map(([name, dir]) => ({ name, dir: dir ?? false })) })

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const files = {
  [list('')]: listing(['src', true], ['README.md']),
  [list('src')]: listing(['a.ts']),
  [read('README.md')]: { text: '# Alpha\n' },
  [read('src/a.ts')]: { text: 'export const a = 1\n' },
}

function mount(routes: Record<string, unknown> = files, options: { app?: boolean } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    '/v1/worktrees/w1/notes': [], '/v1/projects/p1/notes': [], '/v1/notes': [],
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      {options.app ? <App /> : <AppProvider api={fake.api}><Shell /></AppProvider>}
    </StaticServiceProvider>
  ))
  return fake
}

/** Mounts the shell and opens the Editor from the tools rail. */
async function mountEditor(routes: Record<string, unknown> = files) {
  const fake = mount(routes)
  await waitFor(() => expect(screen.getByTitle('Editor').hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByTitle('Editor'))
  return fake
}

const tree = () => within(screen.getByRole('region', { name: 'Files' }))
const row = (name: string) => tree().getByRole('button', { name })
const writes = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'PUT')
const reads = (calls: Array<{ method: string; path: string }>, path: string) => calls.filter((c) => c.path === path)

async function openFile(path: string) {
  fireEvent.click(await waitFor(() => row(path.split('/').pop()!)))
  await waitFor(() => expect(screen.getByRole('textbox', { name: `Contents of ${path}` })).toBeTruthy())
}

test('the tree lists the worktree root and opens a folder only when asked', async () => {
  const fake = await mountEditor()
  await waitFor(() => expect(row('README.md')).toBeTruthy())
  expect(tree().getAllByRole('button').map((b) => b.textContent)).toEqual(['src', 'README.md'])
  expect(reads(fake.calls, list('src'))).toEqual([])
  fireEvent.click(row('src'))
  await waitFor(() => expect(row('a.ts')).toBeTruthy())
  expect(row('src').getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(row('src'))
  expect(tree().queryByRole('button', { name: 'a.ts' })).toBeNull()
  fireEvent.click(row('src'))
  expect(row('a.ts')).toBeTruthy()
  expect(reads(fake.calls, list('src'))).toHaveLength(1)
})

test('clicking a file opens it in the code editor', async () => {
  await mountEditor()
  fireEvent.click(await waitFor(() => row('src')))
  await openFile('src/a.ts')
  expect(codeEditor().text()).toBe('export const a = 1\n')
  expect(screen.getByText('src/a.ts', { selector: '.editor-path' })).toBeTruthy()
  await waitFor(() => expect(codeEditor().language()).toBe('typescript'))
})

test('an edit autosaves after 1.5s, with the path and the full text', async () => {
  const fake = await mountEditor()
  await openFile('README.md')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  codeEditor().type('Hello ', 2)
  expect(screen.getByText('Edited')).toBeTruthy()
  await vi.advanceTimersByTimeAsync(1499)
  expect(writes(fake.calls)).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(writes(fake.calls)).toEqual([{ method: 'PUT', path: `${E}/file`, body: { path: 'README.md', content: '# Hello Alpha\n' } }])
  await vi.waitFor(() => expect(screen.queryByText('Edited')).toBeNull())
})

test('⌘S saves straight away, and so does leaving the editor', async () => {
  const fake = await mountEditor()
  await openFile('README.md')
  codeEditor().type('!', 0)
  codeEditor().save()
  await waitFor(() => expect(writes(fake.calls).map((c) => c.body)).toEqual([{ path: 'README.md', content: '!# Alpha\n' }]))
  codeEditor().type('?', 0)
  codeEditor().blur()
  await waitFor(() => expect(writes(fake.calls)).toHaveLength(2))
  expect(writes(fake.calls)[1]!.body).toEqual({ path: 'README.md', content: '?!# Alpha\n' })
})

test('opening another file saves the one being left, and switching tools saves too', async () => {
  const fake = await mountEditor()
  await openFile('README.md')
  codeEditor().type('1', 0)
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  await waitFor(() => expect(writes(fake.calls).map((c) => c.body)).toEqual([{ path: 'README.md', content: '1# Alpha\n' }]))
  codeEditor().type('2', 0)
  fireEvent.click(screen.getByTitle('Agent'))
  await waitFor(() => expect(writes(fake.calls)).toHaveLength(2))
  expect(writes(fake.calls)[1]!.body).toEqual({ path: 'src/a.ts', content: '2export const a = 1\n' })
})

test('a failed save says why and keeps the edit', async () => {
  await mountEditor({ ...files, [`PUT ${E}/file`]: new ApiError(403, 'path_outside', 'That path is outside the worktree.') })
  await openFile('README.md')
  codeEditor().type('x', 0)
  codeEditor().save()
  expect(await screen.findByText("Couldn't save: That path is outside the worktree.")).toBeTruthy()
  expect(codeEditor().text()).toBe('x# Alpha\n')
})

test('a file that is not text says so instead of opening empty', async () => {
  await mountEditor({ ...files, [list('')]: listing(['logo.bin']), [read('logo.bin')]: new ApiError(422, 'unsupported_text', 'This file is not UTF-8 text.') })
  fireEvent.click(await waitFor(() => row('logo.bin')))
  expect(await screen.findByText("Can't open logo.bin")).toBeTruthy()
  expect(screen.getByText('This file is not UTF-8 text.')).toBeTruthy()
  expect(document.querySelector('.cm-editor')).toBeNull()
})

test("a worktree whose folder is missing says it can't find the files", async () => {
  await mountEditor({ [list('')]: new ApiError(404, 'worktree_missing', "Can't find this worktree's files.") })
  expect(await screen.findByText("Can't find this worktree's files")).toBeTruthy()
})

test('⌘⇧E opens the Editor from the native menu', async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  mount(files, { app: true })
  await waitFor(() => expect(menu.handler).not.toBeNull())
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  menu.handler!({ payload: 'editor' })
  await waitFor(() => expect(row('README.md')).toBeTruthy())
})

test('⌘⇧E opens the Editor in a plain browser', async () => {
  mount(files, { app: true })
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'E', metaKey: true, shiftKey: true })
  await waitFor(() => expect(row('README.md')).toBeTruthy())
})
