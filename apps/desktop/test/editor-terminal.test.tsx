import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import type { Terminal } from '@gouda/plugin-terminal/contract.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

const xterm = vi.hoisted(() => ({ exit: null as ((code: number) => void) | null }))
vi.mock('@gouda/plugin-terminal/client/XtermPane.tsx', () => ({
  XtermPane: (props: { url: string; onExit?(code: number): void }) => {
    xterm.exit = (code) => props.onExit?.(code)
    return <div data-testid="xterm">{props.url}</div>
  },
  xtermOptions: () => ({}),
}))

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  xterm.exit = null
})
afterEach(cleanup)

const E = '/v1/worktrees/w1/editor'
const list = (path: string) => `${E}/list?path=${encodeURIComponent(path)}`
const read = (path: string) => `${E}/read?path=${encodeURIComponent(path)}`
const listing = (...names: string[]): EditorListing => ({ entries: names.map((name) => ({ name, dir: false })) })
const terminal = (id: string, path: string): Terminal => ({ id, worktreeId: 'w1', title: `Editing ${path}`, exited: false, createdAt: 0 })

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

async function mountEditor() {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    '/v1/worktrees/w1/notes': [], '/v1/projects/p1/notes': [], '/v1/notes': [],
    [list('')]: listing('a.ts', 'b.ts'),
    [read('a.ts')]: { text: 'const a = 1\n' },
    [read('b.ts')]: { text: 'const b = 2\n' },
    [`POST ${E}/terminal`]: terminal('t1', 'a.ts'),
  })
  render(() => <StaticServiceProvider client={fake.api}><AppProvider api={fake.api}><Shell /></AppProvider></StaticServiceProvider>)
  await waitFor(() => expect(screen.getByTitle('Editor').hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByTitle('Editor'))
  return fake
}

const tree = () => within(screen.getByRole('region', { name: 'Files' }))
const toggle = () => screen.getByRole('button', { name: 'Edit in your terminal editor' })
const opens = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'POST' && c.path === `${E}/terminal`)

async function openFile(name: string) {
  fireEvent.click(await waitFor(() => tree().getByRole('button', { name })))
  await waitFor(() => expect(screen.getByRole('textbox', { name: `Contents of ${name}` })).toBeTruthy())
}

test('the toggle opens the active file in $EDITOR in a terminal', async () => {
  const fake = await mountEditor()
  await openFile('a.ts')
  expect(toggle().getAttribute('title')).toContain('Uses $EDITOR')
  expect(toggle().getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(toggle())
  expect((await screen.findByTestId('xterm')).textContent).toBe('ws://fake/v1/terminals/t1/stream')
  expect(screen.getByText('Editing a.ts')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'Contents of a.ts' })).toBeNull()
  expect(opens(fake.calls)).toEqual([{ method: 'POST', path: `${E}/terminal`, body: { path: 'a.ts' } }])
  expect(toggle().getAttribute('aria-pressed')).toBe('true')
  expect(localStorage.getItem('gouda.editor.mode')).toBe('terminal')
})

test('in terminal mode, opening a file opens it in $EDITOR', async () => {
  localStorage.setItem('gouda.editor.mode', 'terminal')
  const fake = await mountEditor()
  fireEvent.click(await waitFor(() => tree().getByRole('button', { name: 'b.ts' })))
  await screen.findByTestId('xterm')
  expect(screen.getByText('Editing b.ts')).toBeTruthy()
  expect(opens(fake.calls)).toEqual([{ method: 'POST', path: `${E}/terminal`, body: { path: 'b.ts' } }])
})

test('unsaved text is saved before $EDITOR opens the file', async () => {
  const fake = await mountEditor()
  await openFile('a.ts')
  codeEditor().type('// mine\n', 0)
  fireEvent.click(toggle())
  await screen.findByTestId('xterm')
  const order = fake.calls.filter((c) => c.method === 'PUT' || opens([c]).length).map((c) => c.method)
  expect(order).toEqual(['PUT', 'POST'])
  expect(fake.calls).toContainEqual({ method: 'PUT', path: `${E}/file`, body: { path: 'a.ts', content: '// mine\nconst a = 1\n' } })
})

test("when $EDITOR exits, its terminal closes and the file is read again", async () => {
  const fake = await mountEditor()
  await openFile('a.ts')
  fireEvent.click(toggle())
  await screen.findByTestId('xterm')
  fake.routes[read('a.ts')] = { text: 'const a = 99\n' }
  xterm.exit!(0)
  await waitFor(() => expect(codeEditor().text()).toBe('const a = 99\n'))
  expect(screen.queryByTestId('xterm')).toBeNull()
  expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/terminals/t1' })
  expect(screen.queryByRole('alert')).toBeNull()
})

test('a non-zero exit says so, until the reader moves on', async () => {
  await mountEditor()
  await openFile('a.ts')
  fireEvent.click(toggle())
  await screen.findByTestId('xterm')
  xterm.exit!(3)
  expect((await screen.findByRole('alert')).textContent).toBe('Your editor exited with status 3.')
  await waitFor(() => expect(codeEditor().text()).toBe('const a = 1\n'))

  fireEvent.click(tree().getByRole('button', { name: 'b.ts' }))
  await screen.findByTestId('xterm')
  expect(screen.getByText('Editing b.ts')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

test('switching back to the code editor closes the terminal and reads the file again', async () => {
  const fake = await mountEditor()
  await openFile('a.ts')
  fireEvent.click(toggle())
  await screen.findByTestId('xterm')
  fake.routes[read('a.ts')] = { text: 'const a = 2\n' }
  fireEvent.click(toggle())
  await waitFor(() => expect(codeEditor().text()).toBe('const a = 2\n'))
  expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/terminals/t1' })
  expect(localStorage.getItem('gouda.editor.mode')).toBe('graphical')
})

test("a terminal that can't open says why", async () => {
  const fake = await mountEditor()
  fake.routes[`POST ${E}/terminal`] = new Error('Terminals aren’t available.')
  await openFile('a.ts')
  fireEvent.click(toggle())
  expect(await screen.findByText("Can't open your editor")).toBeTruthy()
  expect(screen.getByText('Terminals aren’t available.')).toBeTruthy()
})
