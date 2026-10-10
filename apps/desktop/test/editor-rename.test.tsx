import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AUTOSAVE_MS } from '@gouda/ui/code-editor/document.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { E, list, listing, mountShell, openFile, openTool, read, row, shown, tree, writes } from './editor-support.tsx'

vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const recoveryKey = (path: string) => `gouda.editor.recovery.${JSON.stringify(['w1', path])}`

/**
 * The Editor over a worktree holding `files`, path to text, plus any empty `folders`. Renaming moves
 * the path and everything under it, and saving writes the text, as the service would.
 */
async function mount(options: { app?: boolean; routes?: Record<string, unknown> } = {}) {
  const files: Record<string, string> = {
    'README.md': '# Alpha\n',
    'src/a.js': 'const a = 1\n',
    'src/b.ts': 'export const b = 2\n',
    'src/lib/deep.ts': 'deep\n',
  }
  const fake = mountShell({}, { app: options.app })
  const sync = () => {
    for (const key of Object.keys(fake.routes)) if (key.startsWith(`${E}/list?`) || key.startsWith(`${E}/read?`)) delete fake.routes[key]
    const dirs = new Map<string, Map<string, boolean>>([['', new Map()]])
    for (const path of Object.keys(files)) {
      const names = path.split('/')
      names.forEach((name, index) => {
        const parent = names.slice(0, index).join('/')
        const isDir = index < names.length - 1
        if (!dirs.has(parent)) dirs.set(parent, new Map())
        dirs.get(parent)!.set(name, isDir)
      })
      fake.routes[read(path)] = { text: files[path] }
    }
    for (const [dir, entries] of dirs) {
      const sorted = [...entries].sort(([a, aDir], [b, bDir]) => (aDir === bDir ? a.localeCompare(b) : aDir ? -1 : 1))
      fake.routes[list(dir)] = listing(...sorted)
    }
  }
  sync()
  fake.routes[`POST ${E}/rename`] = (body: { path: string; name: string }) => {
    const parent = body.path.slice(0, Math.max(0, body.path.lastIndexOf('/')))
    const to = parent ? `${parent}/${body.name}` : body.name
    for (const path of Object.keys(files)) {
      if (path !== body.path && !path.startsWith(`${body.path}/`)) continue
      files[to + path.slice(body.path.length)] = files[path]!
      delete files[path]
    }
    sync()
    return { path: to }
  }
  fake.routes[`PUT ${E}/file`] = (body: { path: string; content: string }) => {
    files[body.path] = body.content
    sync()
    return { revision: '' }
  }
  Object.assign(fake.routes, options.routes)
  await openTool('Editor')
  await waitFor(() => row('README.md'))
  return { ...fake, files }
}

const renames = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'POST' && c.path === `${E}/rename`).map((c) => c.body)
const nameBox = (name: string) => screen.getByRole('textbox', { name: `New name for ${name}` }) as HTMLInputElement
const type = (name: string, value: string) => fireEvent.input(nameBox(name), { target: { value } })
const enter = (name: string) => fireEvent.keyDown(nameBox(name), { key: 'Enter' })
const tabNames = () => screen.getAllByRole('tab').filter((tab) => tab.closest('.editor-tabs')).map((tab) => tab.textContent)
const activeTab = () => screen.getAllByRole('tab').find((tab) => tab.closest('.editor-tabs') && tab.getAttribute('aria-selected') === 'true')?.textContent
const key = (name: string) => fireEvent.keyDown(document.activeElement!, { key: name })
const pick = (label: string) => fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: label }))

async function openSrc() {
  fireEvent.click(row('src'))
  await waitFor(() => row('a.js'))
}

test('F2 asks for a new name with the stem selected, and the open tab follows the rename in place', async () => {
  const fake = await mount()
  await openSrc()
  await openFile('README.md')
  fireEvent.dblClick(row('README.md'))
  await openFile('src/a.js')
  fireEvent.dblClick(row('a.js'))
  await openFile('src/b.ts')
  fireEvent.dblClick(row('b.ts'))
  fireEvent.click(row('a.js'))
  await shown('src/a.js')
  expect(tabNames()).toEqual(['README.md', 'a.js', 'b.ts'])

  row('a.js').focus()
  key('F2')
  const box = nameBox('a.js')
  expect(document.activeElement).toBe(box)
  expect([box.selectionStart, box.selectionEnd]).toEqual([0, 1])
  type('a.js', 'alpha.js')
  enter('a.js')

  await waitFor(() => expect(row('alpha.js').hasAttribute('data-selected')).toBe(true))
  expect(renames(fake.calls)).toEqual([{ path: 'src/a.js', name: 'alpha.js' }])
  expect(tabNames()).toEqual(['README.md', 'alpha.js', 'b.ts'])
  expect(activeTab()).toBe('alpha.js')
  expect(screen.getByRole('textbox', { name: 'Contents of src/alpha.js' })).toBeTruthy()
  expect(tree().queryByRole('treeitem', { name: 'a.js' })).toBeNull()
  await waitFor(() => expect(document.activeElement).toBe(row('alpha.js')))
})

test('unsaved text is saved, then renamed, and later edits save to the new name with highlighting for its extension', async () => {
  const fake = await mount()
  await openSrc()
  await openFile('src/a.js')
  await waitFor(() => expect(codeEditor().language()).toBe('javascript'))
  codeEditor().type('// unsaved\n', 0)

  fireEvent.contextMenu(row('a.js'))
  pick('Rename…')
  type('a.js', 'a.ts')
  enter('a.js')
  await waitFor(() => expect(row('a.ts')).toBeTruthy())

  const order = fake.calls.filter((c) => c.method === 'PUT' || c.path === `${E}/rename`).map((c) => `${c.method} ${(c.body as { path: string }).path}`)
  expect(order).toEqual(['PUT src/a.js', 'POST src/a.js'])
  expect(fake.files['src/a.ts']).toBe('// unsaved\nconst a = 1\n')
  await waitFor(() => expect(codeEditor().language()).toBe('typescript'))

  codeEditor().type('// more\n', 0)
  codeEditor().save()
  await waitFor(() => expect(fake.files['src/a.ts']).toBe('// more\n// unsaved\nconst a = 1\n'))
  expect(fake.files['src/a.js']).toBeUndefined()
  codeEditor().press('z')
  codeEditor().press('z')
  expect(codeEditor().text()).toBe('const a = 1\n')
})

test('an edit made while the rename is under way saves to the new name, never the old', async () => {
  const fake = await mount()
  await openSrc()
  await openFile('src/a.js')
  let finish!: () => void
  const answered = new Promise<void>((resolve) => (finish = resolve))
  const renameOnDisk = fake.routes[`POST ${E}/rename`] as (body: unknown) => unknown
  fake.routes[`POST ${E}/rename`] = async (body: unknown) => {
    await answered
    return renameOnDisk(body)
  }
  row('a.js').focus()
  key('F2')
  type('a.js', 'a.ts')
  enter('a.js')
  await waitFor(() => expect(renames(fake.calls)).toHaveLength(1))
  codeEditor().type('// meanwhile\n', 0)
  await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_MS + 200))
  expect(writes(fake.calls)).toEqual([])
  finish()
  await waitFor(() => expect(fake.files['src/a.ts']).toBe('// meanwhile\nconst a = 1\n'), { timeout: AUTOSAVE_MS + 1000 })
  expect(fake.files['src/a.js']).toBeUndefined()
  expect(writes(fake.calls).map((c) => (c.body as { path: string }).path)).toEqual(['src/a.ts'])
})

test('renaming a folder retargets its open tabs and keeps its folders open', async () => {
  const fake = await mount()
  await openSrc()
  fireEvent.click(row('lib'))
  await openFile('src/lib/deep.ts')
  fireEvent.dblClick(row('deep.ts'))
  await openFile('src/b.ts')
  expect(tabNames()).toEqual(['deep.ts', 'b.ts'])

  fireEvent.contextMenu(row('src'))
  pick('Rename…')
  type('src', 'source')
  enter('src')

  await waitFor(() => expect(row('source').getAttribute('aria-expanded')).toBe('true'))
  expect(renames(fake.calls)).toEqual([{ path: 'src', name: 'source' }])
  expect(row('lib').getAttribute('aria-expanded')).toBe('true')
  expect(row('deep.ts')).toBeTruthy()
  expect(tabNames()).toEqual(['deep.ts', 'b.ts'])
  expect(activeTab()).toBe('b.ts')
  expect(screen.getByRole('tab', { name: 'b.ts' }).hasAttribute('data-preview')).toBe(true)
  expect(screen.getByRole('textbox', { name: 'Contents of source/b.ts' })).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: 'deep.ts' }))
  await shown('source/lib/deep.ts')
  expect(fake.calls.filter((c) => c.method === 'GET' && c.path === read('source/lib/deep.ts'))).toEqual([])
})

test('kept text for a file under a renamed folder moves with it', async () => {
  await mount()
  localStorage.setItem(recoveryKey('src/lib/deep.ts'), JSON.stringify({ text: 'unsaved deep\n' }))
  fireEvent.contextMenu(row('src'))
  pick('Rename…')
  type('src', 'source')
  enter('src')
  await waitFor(() => expect(row('source')).toBeTruthy())
  expect(localStorage.getItem(recoveryKey('src/lib/deep.ts'))).toBeNull()
  expect(JSON.parse(localStorage.getItem(recoveryKey('source/lib/deep.ts'))!)).toEqual({ text: 'unsaved deep\n' })
})

test('a file holding recovered text refuses to be renamed until it is saved or discarded', async () => {
  const fake = await mount()
  localStorage.setItem(recoveryKey('README.md'), JSON.stringify({ text: 'unsaved # Alpha\n' }))
  await openFile('README.md')
  row('README.md').focus()
  key('F2')
  type('README.md', 'READ.md')
  enter('README.md')
  await waitFor(() => expect(tree().getByRole('alert').textContent).toBe('Save or discard the recovered text first.'))
  expect(nameBox('README.md').value).toBe('READ.md')
  expect(renames(fake.calls)).toEqual([])
  expect(fake.calls.filter((c) => c.method === 'PUT')).toEqual([])
})

test('a refused name shows why under the box and keeps what was typed', async () => {
  await mount({ routes: { [`POST ${E}/rename`]: new ApiError(409, 'exists', 'b.ts already exists.') } })
  await openSrc()
  row('a.js').focus()
  key('F2')
  type('a.js', 'b.ts')
  enter('a.js')
  await waitFor(() => expect(tree().getByRole('alert').textContent).toBe('b.ts already exists.'))
  expect(nameBox('a.js').value).toBe('b.ts')
})

test('Escape, or Enter on the same name, puts the box away without renaming', async () => {
  const fake = await mount()
  row('README.md').focus()
  key('F2')
  fireEvent.keyDown(nameBox('README.md'), { key: 'Escape' })
  expect(screen.queryByRole('textbox', { name: 'New name for README.md' })).toBeNull()
  expect(document.activeElement).toBe(row('README.md'))
  key('F2')
  enter('README.md')
  expect(screen.queryByRole('textbox', { name: 'New name for README.md' })).toBeNull()
  expect(document.activeElement).toBe(row('README.md'))
  expect(renames(fake.calls)).toEqual([])
})

test("the root's menu has no Rename", async () => {
  await mount()
  fireEvent.contextMenu(screen.getByRole('region', { name: 'Files' }))
  expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['New file…', 'New folder…'])
})

async function runCommand(title: string) {
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = await screen.findByRole('combobox', { name: 'Command' })
  fireEvent.input(input, { target: { value: title } })
  await waitFor(() => expect(within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option')[0]!.textContent).toContain(title))
  fireEvent.keyDown(input, { key: 'Enter' })
}

test('Rename file… in the palette asks for a new name for the file in front', async () => {
  const fake = await mount({ app: true })
  await openSrc()
  await openFile('src/b.ts')
  await runCommand('Rename file…')
  await waitFor(() => expect(document.activeElement).toBe(nameBox('b.ts')))
  type('b.ts', 'beta.ts')
  enter('b.ts')
  await waitFor(() => expect(tabNames()).toEqual(['beta.ts']))
  expect(renames(fake.calls)).toEqual([{ path: 'src/b.ts', name: 'beta.ts' }])
})
