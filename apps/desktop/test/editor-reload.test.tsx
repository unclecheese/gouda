import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { AUTOSAVE_MS } from '@gouda/ui/code-editor/document.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

const E = '/v1/worktrees/w1/editor'
const list = (path: string) => `${E}/list?path=${encodeURIComponent(path)}`
const read = (path: string) => `${E}/read?path=${encodeURIComponent(path)}`
const listing = (...entries: Array<[string, boolean?]>): EditorListing => ({ entries: entries.map(([name, dir]) => ({ name, dir: dir ?? false })) })
const recoveryKey = (path: string) => `gouda.editor.recovery.${JSON.stringify(['w1', path])}`

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const files = () => ({
  [list('')]: listing(['src', true], ['README.md']),
  [list('src')]: listing(['lib', true], ['a.ts']),
  [list('src/lib')]: listing(['deep.ts']),
  [read('README.md')]: { text: '# Alpha\n' },
  [read('src/a.ts')]: { text: 'export const a = 1\n' },
})

async function mountEditor(routes: Record<string, unknown> = files()) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    '/v1/worktrees/w1/notes': [], '/v1/projects/p1/notes': [], '/v1/notes': [],
    ...routes,
  })
  render(() => <StaticServiceProvider client={fake.api}><AppProvider api={fake.api}><Shell /></AppProvider></StaticServiceProvider>)
  await waitFor(() => expect(screen.getByTitle('Editor').hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByTitle('Editor'))
  return fake
}

const tree = () => within(screen.getByRole('region', { name: 'Files' }))
const row = (name: string) => tree().getByRole('button', { name })
const writes = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'PUT')
const listed = (calls: Array<{ method: string; path: string }>) =>
  calls.filter((c) => c.path.startsWith(`${E}/list?`)).map((c) => decodeURIComponent(c.path.slice(c.path.indexOf('=') + 1)))
const tabNames = () => [...(screen.queryByRole('tablist', { name: 'Open files' })?.querySelectorAll('[role=tab]') ?? [])].map((t) => t.getAttribute('aria-label'))
const dirtyDot = () => document.querySelector('.tab-dot[data-state=dirty]')
const focusWindow = () => window.dispatchEvent(new Event('focus'))
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

async function openFile(path: string) {
  fireEvent.click(await waitFor(() => row(path.split('/').pop()!)))
  await waitFor(() => expect(screen.getByRole('textbox', { name: `Contents of ${path}` })).toBeTruthy())
}

test('a clean file reloads quietly from disk when the window regains focus', async () => {
  const fake = await mountEditor()
  await openFile('README.md')
  fake.routes[read('README.md')] = { text: '# Alpha, by Claude\n' }
  focusWindow()
  await waitFor(() => expect(codeEditor().text()).toBe('# Alpha, by Claude\n'))
  expect(dirtyDot()).toBeNull()
  expect(screen.queryByText('Edited')).toBeNull()
  await settle()
  expect(writes(fake.calls)).toEqual([])
})

test('a dirty file is left alone on focus, and so is one being saved', async () => {
  let finish!: (saved: unknown) => void
  const fake = await mountEditor({ ...files(), [`PUT ${E}/file`]: new Promise((resolve) => (finish = resolve)) })
  await openFile('README.md')
  codeEditor().type('mine ', 0)
  fake.routes[read('README.md')] = { text: 'theirs\n' }
  focusWindow()
  await settle()
  expect(codeEditor().text()).toBe('mine # Alpha\n')

  codeEditor().save()
  await waitFor(() => expect(screen.getByText('Saving…')).toBeTruthy())
  focusWindow()
  await settle()
  expect(codeEditor().text()).toBe('mine # Alpha\n')
  finish({ revision: 'r1' })
  await waitFor(() => expect(screen.queryByText('Saving…')).toBeNull())
  expect(codeEditor().text()).toBe('mine # Alpha\n')
})

test('a clean file in a background tab reloads on focus too', async () => {
  const fake = await mountEditor()
  await openFile('README.md')
  fireEvent.dblClick(row('README.md'))
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  fake.routes[read('README.md')] = { text: '# Changed\n' }
  focusWindow()
  await settle()
  fireEvent.click(screen.getByRole('tab', { name: 'README.md' }))
  await waitFor(() => expect(codeEditor().text()).toBe('# Changed\n'))
  expect(dirtyDot()).toBeNull()
})

test('a file that fails to read on focus goes read-only, and editable again once a read succeeds', async () => {
  const fake = await mountEditor()
  await openFile('README.md')
  fake.routes[read('README.md')] = new ApiError(404, 'not_found', 'No such file.')
  focusWindow()
  expect(await screen.findByText('Read-only: No such file.')).toBeTruthy()
  expect(codeEditor().view.state.readOnly).toBe(true)
  expect(codeEditor().text()).toBe('# Alpha\n')

  fake.routes[read('README.md')] = { text: '# Back\n' }
  focusWindow()
  await waitFor(() => expect(codeEditor().text()).toBe('# Back\n'))
  expect(screen.queryByText(/Read-only/)).toBeNull()
  expect(codeEditor().view.state.readOnly).toBe(false)
})

test('a file that fails to open is tried again when the window regains focus', async () => {
  const fake = await mountEditor({ ...files(), [read('README.md')]: new ApiError(500, 'internal', 'Disk asleep.') })
  fireEvent.click(await waitFor(() => row('README.md')))
  expect(await screen.findByText("Can't open README.md")).toBeTruthy()
  fake.routes[read('README.md')] = { text: '# Alpha\n' }
  focusWindow()
  await waitFor(() => expect(codeEditor().text()).toBe('# Alpha\n'))
})

/** Types into README.md and lets the recovery copy land, then drops the app as a crash would. */
async function crashWithUnsavedText() {
  await mountEditor({ ...files(), [`PUT ${E}/file`]: new Promise(() => {}) })
  await openFile('README.md')
  codeEditor().type('unsaved ', 0)
  await waitFor(() => expect(JSON.parse(localStorage.getItem(recoveryKey('README.md')) ?? 'null')).toEqual({ text: 'unsaved # Alpha\n' }))
  cleanup()
}

/** Leaves README.md open with a recovery copy of unsaved text, as a crash would. */
function seedRecovery() {
  localStorage.setItem('gouda.editor.tabs.w1', JSON.stringify({ files: [{ path: 'README.md', ephemeral: false }], active: 'README.md' }))
  localStorage.setItem(recoveryKey('README.md'), JSON.stringify({ text: 'unsaved # Alpha\n' }))
}

test('unsaved text comes back after a crash, dirty, without being written', async () => {
  await crashWithUnsavedText()
  const fake = await mountEditor()
  await waitFor(() => expect(codeEditor().text()).toBe('unsaved # Alpha\n'))
  expect(tabNames()).toEqual(['README.md'])
  expect(dirtyDot()).toBeTruthy()
  expect(screen.getByText(/Unsaved changes from before Gouda closed/)).toBeTruthy()

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  codeEditor().blur()
  focusWindow()
  await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 2)
  vi.useRealTimers()
  fireEvent.click(screen.getByTitle('Agent'))
  await settle()
  fireEvent.click(screen.getByTitle('Editor'))
  await waitFor(() => expect(codeEditor().text()).toBe('unsaved # Alpha\n'))
  expect(writes(fake.calls)).toEqual([])
})

test('saving recovered text writes it and forgets the copy', async () => {
  seedRecovery()
  const fake = await mountEditor()
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
  await waitFor(() => expect(writes(fake.calls).map((c) => c.body)).toEqual([{ path: 'README.md', content: 'unsaved # Alpha\n' }]))
  await waitFor(() => expect(dirtyDot()).toBeNull())
  expect(screen.queryByText(/Unsaved changes from before Gouda closed/)).toBeNull()
  expect(localStorage.getItem(recoveryKey('README.md'))).toBeNull()
})

test('an edit to recovered text lets autosave take it from there', async () => {
  seedRecovery()
  const fake = await mountEditor()
  await waitFor(() => expect(codeEditor().text()).toBe('unsaved # Alpha\n'))
  codeEditor().type('!', 0)
  expect(screen.queryByText(/Unsaved changes from before Gouda closed/)).toBeNull()
  codeEditor().save()
  await waitFor(() => expect(writes(fake.calls).map((c) => c.body)).toEqual([{ path: 'README.md', content: '!unsaved # Alpha\n' }]))
})

test('discarding recovered text puts the file on disk back, writing nothing', async () => {
  seedRecovery()
  const fake = await mountEditor({ ...files(), [read('README.md')]: { text: '# Alpha, by Claude\n' } })
  fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
  expect(codeEditor().text()).toBe('# Alpha, by Claude\n')
  expect(dirtyDot()).toBeNull()
  expect(localStorage.getItem(recoveryKey('README.md'))).toBeNull()
  await settle()
  expect(writes(fake.calls)).toEqual([])
})

test('closing a tab with recovered text closes it, keeping the text for next time', async () => {
  seedRecovery()
  const fake = await mountEditor()
  await waitFor(() => expect(codeEditor().text()).toBe('unsaved # Alpha\n'))
  fireEvent.click(screen.getByRole('button', { name: 'Close README.md' }))
  await waitFor(() => expect(tabNames()).toEqual([]))
  expect(writes(fake.calls)).toEqual([])
  expect(localStorage.getItem(recoveryKey('README.md'))).not.toBeNull()
  await openFile('README.md')
  expect(codeEditor().text()).toBe('unsaved # Alpha\n')
})

test('recovered text that matches the file on disk is simply forgotten', async () => {
  localStorage.setItem(recoveryKey('README.md'), JSON.stringify({ text: '# Alpha\n' }))
  await mountEditor()
  await openFile('README.md')
  expect(dirtyDot()).toBeNull()
  expect(screen.queryByText(/Unsaved changes from before Gouda closed/)).toBeNull()
  await waitFor(() => expect(localStorage.getItem(recoveryKey('README.md'))).toBeNull())
})

test("the tree lists its loaded folders again, parents first, when the worktree's git status changes", async () => {
  const fake = await mountEditor()
  fireEvent.click(await waitFor(() => row('src')))
  fireEvent.click(await waitFor(() => row('lib')))
  await waitFor(() => expect(row('deep.ts')).toBeTruthy())
  const before = listed(fake.calls).length

  fake.emit('git:status', { worktreeId: 'w2', status: {} })
  await settle()
  expect(listed(fake.calls).length).toBe(before)

  fake.routes[list('src')] = listing(['lib', true], ['a.ts'], ['new.ts'])
  fake.emit('git:status', { worktreeId: 'w1', status: {} })
  await waitFor(() => expect(row('new.ts')).toBeTruthy())
  await waitFor(() => expect(listed(fake.calls).slice(before)).toEqual(['', 'src', 'src/lib']))
})

test('the tree lists its loaded folders again when the events socket reconnects and when the window regains focus', async () => {
  const fake = await mountEditor()
  fireEvent.click(await waitFor(() => row('src')))
  await waitFor(() => expect(row('a.ts')).toBeTruthy())
  const before = listed(fake.calls).length
  fake.emit('socket:reconnected', null)
  await waitFor(() => expect(listed(fake.calls).slice(before)).toEqual(['', 'src']))
  focusWindow()
  await waitFor(() => expect(listed(fake.calls).slice(before)).toEqual(['', 'src', '', 'src']))
})

test('a folder that has gone is forgotten rather than listed again', async () => {
  const fake = await mountEditor()
  fireEvent.click(await waitFor(() => row('src')))
  fireEvent.click(await waitFor(() => row('lib')))
  await waitFor(() => expect(row('deep.ts')).toBeTruthy())
  const before = listed(fake.calls).length
  fake.routes[list('src')] = listing(['a.ts'])
  fake.emit('git:status', { worktreeId: 'w1', status: {} })
  await waitFor(() => expect(tree().queryByRole('button', { name: 'lib' })).toBeNull())
  await settle()
  expect(listed(fake.calls).slice(before)).toEqual(['', 'src'])
})

test('a folder that fails to list keeps its last good listing, says why, and offers Retry', async () => {
  const fake = await mountEditor()
  fireEvent.click(await waitFor(() => row('src')))
  await waitFor(() => expect(row('a.ts')).toBeTruthy())
  fake.routes[list('src')] = new ApiError(500, 'internal', 'Permission denied.')
  focusWindow()
  expect(await tree().findByText('src: Permission denied.')).toBeTruthy()
  expect(row('a.ts')).toBeTruthy()

  fake.routes[list('src')] = listing(['a.ts'], ['b.ts'])
  fireEvent.click(tree().getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(row('b.ts')).toBeTruthy())
  expect(tree().queryByText('src: Permission denied.')).toBeNull()
})

test('a root that fails to list on first load says so with Retry', async () => {
  const fake = await mountEditor({ ...files(), [list('')]: new ApiError(500, 'internal', 'Too many open files.') })
  expect(await tree().findByText('Worktree: Too many open files.')).toBeTruthy()
  fake.routes[list('')] = listing(['README.md'])
  fireEvent.click(tree().getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(row('README.md')).toBeTruthy())
})
