import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

const writeText = vi.fn(async (_text: string) => {})

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  writeText.mockClear()
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
})
afterEach(cleanup)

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
const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id, worktreeId: 'w1', title: `Session ${id}`, harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null, ...extra,
})

const files = {
  [list('')]: listing(['src', true], ['README.md']),
  [list('src')]: listing(['lib', true], ['a.txt']),
  [list('src/lib')]: listing(['deep.txt']),
  [read('src/a.txt')]: { text: 'one\ntwo\nthree\nfour\n' },
  [read('src/lib/deep.txt')]: { text: 'export {}\n' },
}

function mount(sessions: Session[] = [session('s1', { order: 0 }), session('s2', { order: 1 })]) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': sessions, '/v1/sessions/running': { count: 0 },
    '/v1/sessions/s1/events': [], '/v1/sessions/s2/events': [], '/v1/sessions/s1/commands': [], '/v1/sessions/s2/commands': [],
    ...files,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

async function openTool(title: string) {
  await waitFor(() => expect(screen.getByTitle(title).hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByTitle(title))
}

const tree = () => within(screen.getByRole('region', { name: 'Files' }))
const row = (name: string) => tree().getByRole('button', { name })
const prompt = () => screen.getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement

const shown = (path: string) => waitFor(() => expect(screen.getByRole('textbox', { name: `Contents of ${path}` })).toBeTruthy())

/** Opens `src/a.txt` in the Editor. */
async function openFile() {
  await openTool('Editor')
  fireEvent.click(await waitFor(() => row('src')))
  fireEvent.click(await waitFor(() => row('a.txt')))
  await shown('src/a.txt')
}

const addToMessage = () => fireEvent.click(screen.getByRole('button', { name: 'Add to your message to Claude' }))
const command = async (label: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: label }))
}

test('"Add to your message to Claude" puts the path in the active session\'s draft and goes to it', async () => {
  mount()
  await openFile()
  addToMessage()
  await waitFor(() => expect(prompt().value).toBe('src/a.txt '))
  expect(screen.getByRole('tab', { name: /Session s2/ }).getAttribute('aria-selected')).toBe('true')
  await waitFor(() => expect(document.activeElement).toBe(prompt()))
  expect(prompt().selectionStart).toBe('src/a.txt '.length)
})

test('a selection adds its lines, after what the draft already says', async () => {
  mount()
  await openTool('Agent')
  fireEvent.input(await waitFor(() => prompt()), { target: { value: 'Look at' } })
  await openFile()
  codeEditor().select(5, 10)
  addToMessage()
  await waitFor(() => expect(prompt().value).toBe('Look at src/a.txt:2-3 '))
  await openTool('Editor')
  await shown('src/a.txt')
  codeEditor().select(4, 6)
  addToMessage()
  await waitFor(() => expect(prompt().value).toBe('Look at src/a.txt:2-3 src/a.txt:2 '))
})

test('a selection that ends at the start of a line leaves that line out', async () => {
  mount()
  await openFile()
  codeEditor().select(0, 8)
  addToMessage()
  await waitFor(() => expect(prompt().value).toBe('src/a.txt:1-2 '))
})

test('each session keeps its own draft while the composer is off screen', async () => {
  mount()
  await openTool('Agent')
  fireEvent.input(await waitFor(() => prompt()), { target: { value: 'for s2' } })
  fireEvent.click(screen.getByRole('tab', { name: /Session s1/ }))
  await waitFor(() => expect(prompt().value).toBe(''))
  await openFile()
  await openTool('Agent')
  await waitFor(() => expect(prompt().value).toBe(''))
  fireEvent.click(screen.getByRole('tab', { name: /Session s2/ }))
  await waitFor(() => expect(prompt().value).toBe('for s2'))
})

test('with no session running, adding to the message says so and stays in the Editor', async () => {
  mount([])
  await openFile()
  addToMessage()
  expect(await screen.findByText('No session is running in this worktree.')).toBeTruthy()
  expect(screen.getByRole('textbox', { name: 'Contents of src/a.txt' })).toBeTruthy()
})

test('reveal shows the Files tab, opens the folders down to the active file and selects it', async () => {
  localStorage.setItem('gouda.editor.tabs.w1', JSON.stringify({ files: [{ path: 'src/lib/deep.txt', ephemeral: false }], active: 'src/lib/deep.txt' }))
  mount()
  await openTool('Editor')
  await shown('src/lib/deep.txt')
  expect(tree().queryByRole('button', { name: 'deep.txt' })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: 'Search' }))
  await command('Reveal in file tree')
  expect(screen.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('true')
  await waitFor(() => expect(row('deep.txt').hasAttribute('data-selected')).toBe(true))
  expect(row('src').getAttribute('aria-expanded')).toBe('true')
  expect(row('lib').getAttribute('aria-expanded')).toBe('true')
})

test('copy commands put the relative or absolute path on the clipboard and say so', async () => {
  mount()
  await openFile()
  await command('Copy relative path')
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('src/a.txt'))
  expect(await screen.findByText('Copied src/a.txt')).toBeTruthy()
  await command('Copy absolute path')
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('/code/alpha/src/a.txt'))
  expect(await screen.findByText('Copied /code/alpha/src/a.txt')).toBeTruthy()
})
