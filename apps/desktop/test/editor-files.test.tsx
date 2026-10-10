import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { E, list, listing, mountShell, openFile, openTool, read, row, tree } from './editor-support.tsx'

vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

type Disk = Record<string, EditorListing>

const start = (): Disk => ({
  '': listing(['src', true], ['README.md']),
  src: listing(['lib', true], ['a.ts']),
  'src/lib': listing(['deep.ts']),
})

/**
 * The Editor over a worktree whose folders are `disk`. Creating a file or folder adds it, and the
 * folders on the way, to their listings, as the service would.
 */
async function mount(disk: Disk = start(), routes: Record<string, unknown> = {}, options: { app?: boolean; closed?: boolean } = {}) {
  const listings = () => Object.fromEntries(Object.entries(disk).map(([dir, entries]) => [list(dir), entries]))
  const fake = mountShell({
    ...listings(),
    [read('README.md')]: { text: '# Alpha\n' },
    [read('src/a.ts')]: { text: 'export const a = 1\n' },
    ...routes,
  }, options)
  if (!options.closed) await openTool('Editor')
  const relist = () => Object.assign(fake.routes, listings())
  const add = (path: string, dir: boolean) => {
    const names = path.split('/')
    names.forEach((name, index) => {
      const parent = names.slice(0, index).join('/')
      const isDir = index < names.length - 1 || dir
      const entries = (disk[parent] ??= listing()).entries
      if (!entries.some((entry) => entry.name === name)) entries.push({ name, dir: isDir })
      if (isDir) disk[names.slice(0, index + 1).join('/')] ??= listing()
    })
    if (!dir) fake.routes[read(path)] = { text: '' }
    relist()
  }
  for (const kind of ['file', 'folder'] as const) {
    fake.routes[`POST ${E}/${kind}`] ??= (body: { path: string }) => {
      add(body.path, kind === 'folder')
      return { path: body.path }
    }
  }
  if (!options.closed) await waitFor(() => row('README.md'))
  return fake
}

const posts = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'POST' && /\/editor\/(file|folder)$/.test(c.path))
const nameBox = (kind = 'file') => screen.getByRole('textbox', { name: `New ${kind} name` }) as HTMLInputElement
const type = (value: string, kind = 'file') => fireEvent.input(nameBox(kind), { target: { value } })
const enter = (kind = 'file') => fireEvent.keyDown(nameBox(kind), { key: 'Enter' })
const tab = (name: string) => screen.getByRole('tab', { name })
const editorFocused = () => expect(document.activeElement?.closest('.cm-editor')).toBeTruthy()

test('New file in the header makes a file at the root, which opens pinned with the cursor in it', async () => {
  const fake = await mount()
  fireEvent.click(screen.getByRole('button', { name: 'New file' }))
  await waitFor(() => expect(document.activeElement).toBe(nameBox()))
  type('notes.md')
  enter()
  await waitFor(() => expect(row('notes.md')).toBeTruthy())
  expect(posts(fake.calls)).toEqual([{ method: 'POST', path: `${E}/file`, body: { path: 'notes.md' } }])
  await waitFor(() => expect(codeEditor().text()).toBe(''))
  expect(tab('notes.md').hasAttribute('data-preview')).toBe(false)
  await waitFor(editorFocused)
  expect(screen.queryByRole('textbox', { name: 'New file name' })).toBeNull()
})

test('a nested name makes its folders, and the tree opens down to the new file', async () => {
  await mount()
  fireEvent.click(screen.getByRole('button', { name: 'New file' }))
  type('lib/util/strings.ts')
  enter()
  await waitFor(() => expect(row('strings.ts').hasAttribute('data-selected')).toBe(true))
  expect(row('lib').getAttribute('aria-expanded')).toBe('true')
  expect(row('util').getAttribute('aria-expanded')).toBe('true')
  await waitFor(() => expect(tab('strings.ts')).toBeTruthy())
})

test('New folder in the header makes a folder, expanded and selected', async () => {
  const fake = await mount()
  fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
  type('docs/guides', 'folder')
  enter('folder')
  await waitFor(() => expect(row('guides').hasAttribute('data-selected')).toBe(true))
  expect(row('docs').getAttribute('aria-expanded')).toBe('true')
  expect(row('guides').getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(row('guides'))
  expect(posts(fake.calls)).toEqual([{ method: 'POST', path: `${E}/folder`, body: { path: 'docs/guides' } }])
  expect(screen.queryByRole('tab', { name: 'guides' })).toBeNull()
})

test('a refused name shows why under the box and keeps what was typed', async () => {
  const fake = await mount(start(), { [`POST ${E}/file`]: new ApiError(409, 'exists', 'README.md already exists.') })
  fireEvent.click(screen.getByRole('button', { name: 'New file' }))
  type('README.md')
  enter()
  await waitFor(() => expect(tree().getByRole('alert').textContent).toBe('README.md already exists.'))
  expect(nameBox().value).toBe('README.md')
  expect(posts(fake.calls)).toHaveLength(1)
})

test('Escape puts the box away without making anything', async () => {
  const fake = await mount()
  fireEvent.click(screen.getByRole('button', { name: 'New file' }))
  type('nope.ts')
  fireEvent.keyDown(nameBox(), { key: 'Escape' })
  expect(screen.queryByRole('textbox', { name: 'New file name' })).toBeNull()
  expect(posts(fake.calls)).toEqual([])
})

test('leaving an empty box puts it away and leaves focus where it went', async () => {
  const fake = await mount()
  fireEvent.contextMenu(row('src'))
  pick('New folder…')
  await waitFor(() => expect(document.activeElement).toBe(nameBox('folder')))
  const pulledBack = vi.spyOn(row('src'), 'focus')
  const elsewhere = screen.getByRole('button', { name: 'Hide sidebar' })
  elsewhere.focus()
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'New folder name' })).toBeNull())
  expect(document.activeElement).toBe(elsewhere)
  expect(pulledBack).not.toHaveBeenCalled()
  expect(posts(fake.calls)).toEqual([])
})

const menuItems = () => within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)
const pick = (label: string) => fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: label }))

test("a folder's menu makes a file inside it", async () => {
  const fake = await mount()
  fireEvent.contextMenu(row('src'))
  expect(menuItems()).toEqual(['New file…', 'New folder…', 'Rename…', 'Delete'])
  pick('New file…')
  await waitFor(() => expect(document.activeElement).toBe(nameBox()))
  expect(row('src').getAttribute('aria-expanded')).toBe('true')
  type('b.ts')
  enter()
  await waitFor(() => expect(tab('b.ts')).toBeTruthy())
  expect(posts(fake.calls)[0]!.body).toEqual({ path: 'src/b.ts' })
})

test("a file's menu makes a folder beside it", async () => {
  const fake = await mount()
  fireEvent.click(row('src'))
  await waitFor(() => row('a.ts'))
  fireEvent.contextMenu(row('a.ts'))
  pick('New folder…')
  type('util', 'folder')
  enter('folder')
  await waitFor(() => expect(row('util').hasAttribute('data-selected')).toBe(true))
  expect(posts(fake.calls)[0]!.body).toEqual({ path: 'src/util' })
})

test('the empty area under the rows has a menu for the root', async () => {
  const fake = await mount()
  fireEvent.contextMenu(screen.getByRole('region', { name: 'Files' }))
  pick('New folder…')
  type('docs', 'folder')
  enter('folder')
  await waitFor(() => expect(row('docs')).toBeTruthy())
  expect(posts(fake.calls)[0]!.body).toEqual({ path: 'docs' })
})

const key = (name: string, init: Record<string, unknown> = {}) => fireEvent.keyDown(document.activeElement!, { key: name, ...init })

test('arrow keys move the selection through the open rows, opening and closing folders, and Enter opens a file', async () => {
  await mount()
  row('src').focus()
  fireEvent.focus(row('src'))
  key('ArrowRight')
  await waitFor(() => expect(row('src').getAttribute('aria-expanded')).toBe('true'))
  await waitFor(() => row('a.ts'))
  key('ArrowDown')
  expect(document.activeElement).toBe(row('lib'))
  expect(row('lib').hasAttribute('data-selected')).toBe(true)
  key('ArrowDown')
  expect(document.activeElement).toBe(row('a.ts'))
  key('ArrowDown')
  expect(document.activeElement).toBe(row('README.md'))
  key('ArrowDown')
  expect(document.activeElement).toBe(row('README.md'))
  key('ArrowUp')
  key('ArrowLeft')
  expect(document.activeElement).toBe(row('src'))
  key('ArrowLeft')
  expect(row('src').getAttribute('aria-expanded')).toBe('false')
  key('ArrowDown')
  expect(document.activeElement).toBe(row('README.md'))
  key('Enter')
  await waitFor(() => expect(codeEditor().text()).toBe('# Alpha\n'))
})

test('Shift+F10 and the menu key open the selected row’s menu, focused on its first item, and Escape gives focus back', async () => {
  await mount()
  row('src').focus()
  fireEvent.focus(row('src'))
  key('F10', { shiftKey: true })
  expect(menuItems()).toEqual(['New file…', 'New folder…', 'Rename…', 'Delete'])
  expect(document.activeElement?.textContent).toBe('New file…')
  key('ArrowDown')
  expect(document.activeElement?.textContent).toBe('New folder…')
  key('Escape')
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(row('src'))

  key('ContextMenu')
  key('ArrowDown')
  fireEvent.click(document.activeElement!)
  await waitFor(() => expect(document.activeElement).toBe(nameBox('folder')))
})

test('the tree is one Tab stop, which the arrow keys move', async () => {
  await mount()
  const files = within(screen.getByRole('tree', { name: 'Files' }))
  const stops = () => files.getAllByRole('treeitem').filter((item) => item.tabIndex === 0).map((item) => item.textContent)
  expect(files.getAllByRole('treeitem').map((item) => [item.textContent, item.getAttribute('aria-level')])).toEqual([['src', '1'], ['README.md', '1']])
  expect(stops()).toEqual(['src'])
  row('src').focus()
  key('ArrowDown')
  expect(document.activeElement).toBe(row('README.md'))
  expect(stops()).toEqual(['README.md'])
  expect(row('README.md').getAttribute('aria-selected')).toBe('true')
  key('ArrowUp')
  key('ArrowRight')
  await waitFor(() => row('lib'))
  expect(row('lib').getAttribute('aria-level')).toBe('2')
  expect(stops()).toEqual(['src'])
})

test('the file open in front is the selected row', async () => {
  await mount()
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  expect(row('a.ts').hasAttribute('data-selected')).toBe(true)
  expect(row('src').hasAttribute('data-selected')).toBe(false)
})

async function runCommand(title: string) {
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = await screen.findByRole('combobox', { name: 'Command' })
  fireEvent.input(input, { target: { value: title } })
  await waitFor(() => expect(within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option')[0]!.textContent).toContain(title))
  fireEvent.keyDown(input, { key: 'Enter' })
}

test('New file… in the palette asks for a name in the folder of the file in front', async () => {
  const fake = await mount(start(), {}, { app: true })
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  await runCommand('New file…')
  await waitFor(() => expect(document.activeElement).toBe(nameBox()))
  type('b.ts')
  enter()
  await waitFor(() => expect(tab('b.ts')).toBeTruthy())
  expect(posts(fake.calls)[0]!.body).toEqual({ path: 'src/b.ts' })
})

test('New file… in the palette opens the Editor to ask for the name when another tool is in front', async () => {
  const fake = await mount(start(), {}, { app: true, closed: true })
  await waitFor(() => expect(screen.getByTitle('Editor').hasAttribute('disabled')).toBe(false))
  expect(screen.queryByRole('region', { name: 'Files' })).toBeNull()
  await runCommand('New file…')
  await waitFor(() => expect(document.activeElement).toBe(nameBox()))
  type('notes.md')
  enter()
  await waitFor(() => expect(tab('notes.md')).toBeTruthy())
  expect(posts(fake.calls)[0]!.body).toEqual({ path: 'notes.md' })
})

test('New folder… in the palette makes one at the root with no file in front', async () => {
  const fake = await mount(start(), {}, { app: true })
  await runCommand('New folder…')
  await waitFor(() => expect(document.activeElement).toBe(nameBox('folder')))
  type('docs', 'folder')
  enter('folder')
  await waitFor(() => expect(row('docs')).toBeTruthy())
  expect(posts(fake.calls)[0]!.body).toEqual({ path: 'docs' })
})
