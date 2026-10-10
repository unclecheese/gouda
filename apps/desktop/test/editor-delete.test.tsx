import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { AUTOSAVE_MS } from '@gouda/ui/code-editor/document.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { E, list, listing, mountShell, openFile, openTool, read, row, shown, tree, writes } from './editor-support.tsx'

vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

type Disk = Record<string, EditorListing>

const start = (): Disk => ({
  '': listing(['src', true], ['README.md']),
  src: listing(['lib', true], ['a.ts']),
  'src/lib': listing(['deep.ts']),
})

const entry = (path: string) => `${E}/entry?path=${encodeURIComponent(path)}`
const recoveryKey = (path: string) => `gouda.editor.recovery.${JSON.stringify(['w1', path])}`

/** The Editor over `disk`, where a delete takes the path out of its folder's listing, as the service would. */
async function mount(options: { app?: boolean; trash?: Error; until?: Promise<void> } = {}) {
  const disk = start()
  const listings = () => Object.fromEntries(Object.entries(disk).map(([dir, entries]) => [list(dir), entries]))
  const fake = mountShell({
    ...listings(),
    [read('README.md')]: { text: '# Alpha\n' },
    [read('src/a.ts')]: { text: 'export const a = 1\n' },
    [read('src/lib/deep.ts')]: { text: 'export const deep = 1\n' },
  }, { app: options.app })
  const trashed: string[] = []
  fake.api.del = async <T,>(path: string) => {
    fake.calls.push({ method: 'DELETE', path })
    await options.until
    if (options.trash) throw options.trash
    const gone = decodeURIComponent(path.slice(path.indexOf('=') + 1))
    trashed.push(gone)
    const slash = gone.lastIndexOf('/')
    const parent = slash < 0 ? '' : gone.slice(0, slash)
    disk[parent]!.entries = disk[parent]!.entries.filter((e) => e.name !== gone.slice(slash + 1))
    Object.assign(fake.routes, listings())
    return null as T
  }
  await openTool('Editor')
  await waitFor(() => row('README.md'))
  return { ...fake, disk, trashed, sync: () => Object.assign(fake.routes, listings()) }
}

const dialog = () => screen.getByRole('dialog')
const menuItems = () => within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)
const pick = (label: string) => fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: label }))
const confirm = () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Move to Trash' }))
const tabNames = () => [...(screen.queryByRole('tablist', { name: 'Open files' })?.querySelectorAll('[role=tab]') ?? [])].map((tab) => tab.getAttribute('aria-label'))
const select = (name: string) => {
  row(name).focus()
  fireEvent.focus(row(name))
}

test("a file's menu moves it to the Trash after asking, and its tab closes", async () => {
  const fake = await mount()
  await openFile('README.md')
  fireEvent.contextMenu(row('README.md'))
  expect(menuItems()).toEqual(['New file…', 'New folder…', 'Rename…', 'Delete'])
  pick('Delete')
  expect(dialog().getAttribute('aria-label')).toBe('Move README.md to the Trash?')
  expect(within(dialog()).queryByRole('alert')).toBeNull()
  confirm()
  await waitFor(() => expect(tree().queryByRole('treeitem', { name: 'README.md' })).toBeNull())
  expect(fake.trashed).toEqual(['README.md'])
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(tabNames()).toEqual([])
  expect(writes(fake.calls)).toEqual([])
})

test('Cancel leaves the file alone', async () => {
  const fake = await mount()
  fireEvent.contextMenu(row('README.md'))
  pick('Delete')
  fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fake.trashed).toEqual([])
  expect(row('README.md')).toBeTruthy()
})

test('Delete and ⌘⌫ on the selected row ask too', async () => {
  const fake = await mount()
  select('README.md')
  fireEvent.keyDown(row('README.md'), { key: 'Delete' })
  expect(dialog().getAttribute('aria-label')).toBe('Move README.md to the Trash?')
  fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
  select('src')
  fireEvent.keyDown(row('src'), { key: 'Backspace', metaKey: true })
  expect(dialog().getAttribute('aria-label')).toBe('Move src to the Trash?')
  confirm()
  await waitFor(() => expect(fake.trashed).toEqual(['src']))
})

test('a folder going to the Trash closes every tab inside it without writing, warning first about unsaved text', async () => {
  const fake = await mount()
  await openFile('README.md')
  fireEvent.dblClick(row('README.md'))
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  fireEvent.dblClick(row('a.ts'))
  fireEvent.click(row('lib'))
  await openFile('src/lib/deep.ts')
  codeEditor().type('unsaved ', 0)
  expect(tabNames()).toEqual(['README.md', 'a.ts', 'deep.ts'])
  fireEvent.contextMenu(row('src'))
  pick('Delete')
  expect(within(dialog()).getByRole('alert').textContent).toBe('1 open file has unsaved changes.')
  confirm()
  await waitFor(() => expect(tabNames()).toEqual(['README.md']))
  await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_MS + 200))
  expect(writes(fake.calls)).toEqual([])
  expect(localStorage.getItem(recoveryKey('src/lib/deep.ts'))).toBeNull()
  expect(tree().queryByRole('treeitem', { name: 'src' })).toBeNull()
})

test('unsaved text kept for recovery under the path is dropped, so a new file there starts clean', async () => {
  localStorage.setItem('gouda.editor.tabs.w1', JSON.stringify({ files: [{ path: 'src/a.ts', ephemeral: false }], active: 'src/a.ts' }))
  localStorage.setItem(recoveryKey('src/a.ts'), JSON.stringify({ text: 'held\n' }))
  localStorage.setItem(recoveryKey('src/lib/deep.ts'), JSON.stringify({ text: 'kept from before\n' }))
  localStorage.setItem(recoveryKey('README.md'), JSON.stringify({ text: 'other\n' }))
  const fake = await mount()
  await shown('src/a.ts')
  fireEvent.contextMenu(row('src'))
  pick('Delete')
  expect(within(dialog()).getByRole('alert').textContent).toBe('1 open file has unsaved changes.')
  confirm()
  await waitFor(() => expect(tabNames()).toEqual([]))
  expect(localStorage.getItem(recoveryKey('src/a.ts'))).toBeNull()
  expect(localStorage.getItem(recoveryKey('src/lib/deep.ts'))).toBeNull()
  expect(localStorage.getItem(recoveryKey('README.md'))).not.toBeNull()
  expect(writes(fake.calls)).toEqual([])
})

test('a Trash that fails says why and leaves the file and its tab', async () => {
  const fake = await mount({ trash: new ApiError(500, 'trash_failed', "Couldn't move README.md to the Trash: no permission") })
  await openFile('README.md')
  codeEditor().type('mine ', 0)
  fireEvent.contextMenu(row('README.md'))
  pick('Delete')
  confirm()
  await waitFor(() => expect(within(dialog()).getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
    '1 open file has unsaved changes.',
    "Couldn't move README.md to the Trash: no permission",
  ]))
  fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
  expect(tabNames()).toEqual(['README.md'])
  expect(codeEditor().text()).toBe('mine # Alpha\n')
  expect(row('README.md')).toBeTruthy()
  expect(fake.calls.filter((c) => c.method === 'DELETE')).toEqual([{ method: 'DELETE', path: entry('README.md') }])
})

test('a folder going to the Trash is no longer open, so a new one by that name starts closed', async () => {
  const fake = await mount()
  fireEvent.click(row('src'))
  await waitFor(() => row('lib'))
  fireEvent.contextMenu(row('src'))
  pick('Delete')
  confirm()
  await waitFor(() => expect(tree().queryByRole('treeitem', { name: 'src' })).toBeNull())
  fake.disk[''] = listing(['src', true], ['README.md'])
  fake.sync()
  fake.emit('git:status', { worktreeId: 'w1' })
  await waitFor(() => row('src'))
  expect(row('src').getAttribute('aria-expanded')).toBe('false')
})

test('an autosave due while the Trash answers never writes the file back', async () => {
  let finish!: () => void
  const fake = await mount({ until: new Promise((resolve) => (finish = resolve)) })
  await openFile('README.md')
  codeEditor().type('mine ', 0)
  fireEvent.contextMenu(row('README.md'))
  pick('Delete')
  confirm()
  await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_MS + 200))
  finish()
  await waitFor(() => expect(tabNames()).toEqual([]))
  await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_MS + 200))
  expect(writes(fake.calls)).toEqual([])
})

test('edits held while the Trash answers save again once it fails', async () => {
  let finish!: () => void
  const fake = await mount({ until: new Promise((resolve) => (finish = resolve)), trash: new ApiError(500, 'trash_failed', "Couldn't move README.md to the Trash: no permission") })
  await openFile('README.md')
  codeEditor().type('mine ', 0)
  fireEvent.contextMenu(row('README.md'))
  pick('Delete')
  confirm()
  await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_MS + 200))
  expect(writes(fake.calls)).toEqual([])
  finish()
  await waitFor(() => expect(writes(fake.calls)).toEqual([{ method: 'PUT', path: `${E}/file`, body: { path: 'README.md', content: 'mine # Alpha\n' } }]), { timeout: AUTOSAVE_MS + 1000 })
  expect(tabNames()).toEqual(['README.md'])
})

async function runCommand(title: string) {
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = await screen.findByRole('combobox', { name: 'Command' })
  fireEvent.input(input, { target: { value: title } })
  await waitFor(() => expect(within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option')[0]!.textContent).toContain(title))
  fireEvent.keyDown(input, { key: 'Enter' })
}

test('Delete file in the palette asks about the file in front', async () => {
  const fake = await mount({ app: true })
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  await runCommand('Delete file')
  await waitFor(() => expect(dialog().getAttribute('aria-label')).toBe('Move a.ts to the Trash?'))
  confirm()
  await waitFor(() => expect(fake.trashed).toEqual(['src/a.ts']))
  await waitFor(() => expect(tabNames()).toEqual([]))
})

test('Delete file in the palette with no file open says to open one', async () => {
  const fake = await mount({ app: true })
  await runCommand('Delete file')
  await waitFor(() => expect(screen.getByText('Open a file to delete it.')).toBeTruthy())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fake.calls.filter((c) => c.method === 'DELETE')).toEqual([])
})
