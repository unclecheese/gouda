import { cleanup, fireEvent, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Terminal } from '@gouda/plugin-terminal/contract.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { E, list, listing, mountEditor, openFile, read, tree } from './editor-support.tsx'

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

const terminal = (id: string, path: string): Terminal => ({ id, worktreeId: 'w1', title: `Editing ${path}`, exited: false, createdAt: 0 })

const files = {
  [list('')]: listing(['a.ts'], ['b.ts']),
  [read('a.ts')]: { text: 'const a = 1\n' },
  [read('b.ts')]: { text: 'const b = 2\n' },
  [`POST ${E}/terminal`]: terminal('t1', 'a.ts'),
}

const toggle = () => screen.getByRole('button', { name: 'Edit in your terminal editor' })
const opens = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'POST' && c.path === `${E}/terminal`)

test('the toggle opens the active file in $EDITOR in a terminal', async () => {
  const fake = await mountEditor(files)
  await openFile('a.ts')
  expect(toggle().getAttribute('title')).toContain('Uses $EDITOR')
  expect(toggle().getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(toggle())
  expect((await screen.findByTestId('xterm')).textContent).toBe('ws://fake/v1/terminals/t1/stream')
  expect(screen.getByText('Editing a.ts')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'Contents of a.ts' })).toBeNull()
  expect(opens(fake.calls)).toEqual([{ method: 'POST', path: `${E}/terminal`, body: { path: 'a.ts' } }])
  expect(toggle().getAttribute('aria-pressed')).toBe('true')
  expect(localStorage.getItem('gouda.editor.mode')).toBe('"terminal"')
})

test('in terminal mode, opening a file opens it in $EDITOR', async () => {
  localStorage.setItem('gouda.editor.mode', '"terminal"')
  const fake = await mountEditor(files)
  fireEvent.click(await waitFor(() => tree().getByRole('treeitem', { name: 'b.ts' })))
  await screen.findByTestId('xterm')
  expect(screen.getByText('Editing b.ts')).toBeTruthy()
  expect(opens(fake.calls)).toEqual([{ method: 'POST', path: `${E}/terminal`, body: { path: 'b.ts' } }])
})

test('unsaved text is saved before $EDITOR opens the file', async () => {
  const fake = await mountEditor(files)
  await openFile('a.ts')
  codeEditor().type('// mine\n', 0)
  fireEvent.click(toggle())
  await screen.findByTestId('xterm')
  const order = fake.calls.filter((c) => c.method === 'PUT' || opens([c]).length).map((c) => c.method)
  expect(order).toEqual(['PUT', 'POST'])
  expect(fake.calls).toContainEqual({ method: 'PUT', path: `${E}/file`, body: { path: 'a.ts', content: '// mine\nconst a = 1\n' } })
})

test("when $EDITOR exits, its terminal closes and the file is read again", async () => {
  const fake = await mountEditor(files)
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
  await mountEditor(files)
  await openFile('a.ts')
  fireEvent.click(toggle())
  await screen.findByTestId('xterm')
  xterm.exit!(3)
  expect((await screen.findByRole('alert')).textContent).toBe('Your editor exited with status 3.')
  await waitFor(() => expect(codeEditor().text()).toBe('const a = 1\n'))

  fireEvent.click(tree().getByRole('treeitem', { name: 'b.ts' }))
  await screen.findByTestId('xterm')
  expect(screen.getByText('Editing b.ts')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

test('an editor stopped by a signal says it was stopped', async () => {
  await mountEditor(files)
  await openFile('a.ts')
  fireEvent.click(toggle())
  await screen.findByTestId('xterm')
  xterm.exit!(-1)
  expect((await screen.findByRole('alert')).textContent).toBe('Your editor was stopped.')
})

test('switching back to the code editor closes the terminal and reads the file again', async () => {
  const fake = await mountEditor(files)
  await openFile('a.ts')
  fireEvent.click(toggle())
  await screen.findByTestId('xterm')
  fake.routes[read('a.ts')] = { text: 'const a = 2\n' }
  fireEvent.click(toggle())
  await waitFor(() => expect(codeEditor().text()).toBe('const a = 2\n'))
  expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/terminals/t1' })
  expect(localStorage.getItem('gouda.editor.mode')).toBe('"graphical"')
})

test("a terminal that can't open says why", async () => {
  const fake = await mountEditor(files)
  fake.routes[`POST ${E}/terminal`] = new Error('Terminals aren’t available.')
  await openFile('a.ts')
  fireEvent.click(toggle())
  expect(await screen.findByText("Can't open your editor")).toBeTruthy()
  expect(screen.getByText('Terminals aren’t available.')).toBeTruthy()
})
