import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { LineMarkers } from '@gouda/plugin-editor/contract/markers.ts'
import { markedLines } from '@gouda/plugin-editor/client/line-markers.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { E, list, listing, mountEditor, mountShell, openFile, openTool, read, row, tree, writes } from './editor-support.tsx'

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

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const markers = (path: string, text: string) => `${E}/line-markers?path=${encodeURIComponent(path)}&revision=${sha(text)}`
const uncommitted = (text: string, ...ranges: Array<[number, number]>): LineMarkers => ({
  revision: sha(text),
  markers: [{ kind: 'uncommitted', ranges: ranges.map(([from, to]) => ({ from, to })) }],
})

const files = {
  [list('')]: listing(['src', true], ['README.md']),
  [list('src')]: listing(['a.ts'], ['b.ts']),
  [read('README.md')]: { text: '# Alpha\n' },
  [read('src/a.ts')]: { text: 'export const a = 1\n' },
  [read('src/b.ts')]: { text: 'export const b = 2\n' },
}

const reads = (calls: Array<{ method: string; path: string }>, path: string) => calls.filter((c) => c.path === path)

test('the tree lists the worktree root and opens a folder only when asked', async () => {
  const fake = await mountEditor(files)
  await waitFor(() => expect(row('README.md')).toBeTruthy())
  expect(tree().getAllByRole('treeitem').map((item) => item.textContent)).toEqual(['src', 'README.md'])
  expect(reads(fake.calls, list('src'))).toEqual([])
  fireEvent.click(row('src'))
  await waitFor(() => expect(row('a.ts')).toBeTruthy())
  expect(row('src').getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(row('src'))
  expect(tree().queryByRole('treeitem', { name: 'a.ts' })).toBeNull()
  fireEvent.click(row('src'))
  expect(row('a.ts')).toBeTruthy()
  expect(reads(fake.calls, list('src'))).toHaveLength(1)
})

test('clicking a file opens it in the code editor', async () => {
  await mountEditor(files)
  fireEvent.click(await waitFor(() => row('src')))
  await openFile('src/a.ts')
  expect(codeEditor().text()).toBe('export const a = 1\n')
  expect(screen.getByText('src/a.ts', { selector: '.editor-path' })).toBeTruthy()
  await waitFor(() => expect(codeEditor().language()).toBe('typescript'))
})

test('an edit autosaves after 1.5s, with the path and the full text', async () => {
  const fake = await mountEditor(files)
  await openFile('README.md')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  codeEditor().type('Hello ', 2)
  expect(screen.getByText('Edited')).toBeTruthy()
  await vi.advanceTimersByTimeAsync(1499)
  expect(writes(fake.calls)).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(writes(fake.calls)).toEqual([{ method: 'PUT', path: `${E}/file`, body: { path: 'README.md', content: '# Hello Alpha\n' } }])
  await vi.waitFor(() => expect(screen.queryByText('Edited')).toBeNull(), { timeout: 5_000 })
})

test('⌘S saves straight away, and so does leaving the editor', async () => {
  const fake = await mountEditor(files)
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
  const fake = await mountEditor(files)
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
  mountShell(files, { app: true })
  await waitFor(() => expect(menu.handler).not.toBeNull())
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  menu.handler!({ payload: 'editor' })
  await waitFor(() => expect(row('README.md')).toBeTruthy())
})

test('⌘⇧E opens the Editor in a plain browser', async () => {
  mountShell(files, { app: true })
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'E', metaKey: true, shiftKey: true })
  await waitFor(() => expect(row('README.md')).toBeTruthy())
})

const openFiles = () => screen.queryByRole('tablist', { name: 'Open files' })
const tab = (name: string) => within(openFiles()!).getByRole('tab', { name })
const tabNames = () => [...(openFiles()?.querySelectorAll('[role=tab]') ?? [])].map((t) => t.getAttribute('aria-label'))
const isPreview = (name: string) => tab(name).hasAttribute('data-preview')
const dirtyDot = (name: string) => within(tab(name)).queryByRole('img', { name: 'Unsaved changes' })
const closeButton = (name: string) => screen.getByRole('button', { name: `Close ${name}` })

test('a click previews a file in an italic tab, and the next preview takes its place', async () => {
  await mountEditor(files)
  await openFile('README.md')
  expect(tabNames()).toEqual(['README.md'])
  expect(isPreview('README.md')).toBe(true)
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  expect(tabNames()).toEqual(['a.ts'])
  expect(tab('a.ts').getAttribute('aria-selected')).toBe('true')
})

test('a double click in the tree or on the tab pins a preview, and so does an edit', async () => {
  await mountEditor(files)
  await openFile('README.md')
  fireEvent.dblClick(row('README.md'))
  expect(isPreview('README.md')).toBe(false)
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  expect(tabNames()).toEqual(['README.md', 'a.ts'])
  fireEvent.dblClick(tab('a.ts'))
  expect(isPreview('a.ts')).toBe(false)
  await openFile('src/b.ts')
  codeEditor().type('// ', 0)
  expect(isPreview('b.ts')).toBe(false)
  fireEvent.click(tab('README.md'))
  await waitFor(() => expect(codeEditor().text()).toBe('# Alpha\n'))
  expect(tabNames()).toEqual(['README.md', 'a.ts', 'b.ts'])
})

test('the dirty dot shows an unsaved edit and clears when undo gets back to the saved text', async () => {
  await mountEditor(files)
  await openFile('README.md')
  expect(dirtyDot('README.md')).toBeNull()
  codeEditor().type('x', 0)
  expect(dirtyDot('README.md')).toBeTruthy()
  codeEditor().press('z')
  expect(codeEditor().text()).toBe('# Alpha\n')
  expect(dirtyDot('README.md')).toBeNull()
})

test('closing a tab waits for its save', async () => {
  let finish!: (saved: unknown) => void
  const fake = await mountEditor({ ...files, [`PUT ${E}/file`]: new Promise((resolve) => (finish = resolve)) })
  await openFile('README.md')
  codeEditor().type('x', 0)
  fireEvent.click(closeButton('README.md'))
  await waitFor(() => expect(writes(fake.calls).map((c) => c.body)).toEqual([{ path: 'README.md', content: 'x# Alpha\n' }]))
  expect(tabNames()).toEqual(['README.md'])
  finish({ revision: 'r1' })
  await waitFor(() => expect(tabNames()).toEqual([]))
  expect(screen.getByText('No file open')).toBeTruthy()
})

test('an edit made while closing is saved too, and then the tab closes', async () => {
  let finish!: (saved: unknown) => void
  const fake = await mountEditor({ ...files, [`PUT ${E}/file`]: new Promise((resolve) => (finish = resolve)) })
  await openFile('README.md')
  codeEditor().type('x', 0)
  fireEvent.click(closeButton('README.md'))
  await waitFor(() => expect(writes(fake.calls)).toHaveLength(1))
  codeEditor().type('y', 0)
  finish({ revision: 'r1' })
  await waitFor(() => expect(tabNames()).toEqual([]))
  expect(writes(fake.calls).map((c) => c.body)).toEqual([{ path: 'README.md', content: 'x# Alpha\n' }, { path: 'README.md', content: 'yx# Alpha\n' }])
})

test('a tab whose save fails stays open, comes to the front and says why', async () => {
  await mountEditor({ ...files, [`PUT ${E}/file`]: new ApiError(500, 'internal', 'Disk full.') })
  await openFile('README.md')
  codeEditor().type('x', 0)
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  fireEvent.click(closeButton('README.md'))
  await waitFor(() => expect(tab('README.md').getAttribute('aria-selected')).toBe('true'))
  expect(tabNames()).toEqual(['README.md', 'a.ts'])
  expect(await screen.findByText("Couldn't save: Disk full.")).toBeTruthy()
  expect(codeEditor().text()).toBe('x# Alpha\n')
})

test('the open tabs and the active one come back after a remount, and after a reload', async () => {
  await mountEditor(files)
  await openFile('README.md')
  fireEvent.dblClick(row('README.md'))
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  fireEvent.click(screen.getByTitle('Agent'))
  await waitFor(() => expect(tabNames()).toEqual([]))
  fireEvent.click(screen.getByTitle('Editor'))
  await waitFor(() => expect(tabNames()).toEqual(['README.md', 'a.ts']))
  expect(isPreview('a.ts')).toBe(true)
  expect(tab('a.ts').getAttribute('aria-selected')).toBe('true')
  expect(codeEditor().text()).toBe('export const a = 1\n')

  cleanup()
  const fake = await mountEditor(files)
  await waitFor(() => expect(tabNames()).toEqual(['README.md', 'a.ts']))
  await waitFor(() => expect(codeEditor().text()).toBe('export const a = 1\n'))
  expect(reads(fake.calls, read('README.md'))).toEqual([])
})

test('closing and reopening a file keeps its undo history', async () => {
  const fake = await mountEditor(files)
  await openFile('README.md')
  codeEditor().type('x', 0)
  codeEditor().save()
  await waitFor(() => expect(writes(fake.calls)).toHaveLength(1))
  fake.routes[read('README.md')] = { text: 'x# Alpha\n' }
  fireEvent.click(closeButton('README.md'))
  await waitFor(() => expect(tabNames()).toEqual([]))
  await openFile('README.md')
  expect(codeEditor().text()).toBe('x# Alpha\n')
  codeEditor().press('z')
  expect(codeEditor().text()).toBe('# Alpha\n')
})

test('a reopened file puts the selection back where it was, clamped to the text on disk', async () => {
  const fake = await mountEditor(files)
  await openFile('README.md')
  codeEditor().select(3, 5)
  fireEvent.click(closeButton('README.md'))
  await waitFor(() => expect(tabNames()).toEqual([]))
  await openFile('README.md')
  expect(codeEditor().selection()).toEqual({ anchor: 3, head: 5 })
  codeEditor().select(8)
  fireEvent.click(closeButton('README.md'))
  await waitFor(() => expect(tabNames()).toEqual([]))
  fake.routes[read('README.md')] = { text: 'x\n' }
  await openFile('README.md')
  expect(codeEditor().text()).toBe('x\n')
  expect(codeEditor().selection()).toEqual({ anchor: 2, head: 2 })
})

test('saved tabs are capped at 32 KiB, dropping the oldest and keeping the active one', async () => {
  const deep = (i: number) => `${'deep/'.repeat(40)}file-${i}.ts`
  const many = Array.from({ length: 200 }, (_, i) => ({ path: deep(i), ephemeral: false }))
  localStorage.setItem('gouda.editor.tabs.w1', JSON.stringify({ files: many, active: deep(0) }))
  await mountEditor({ ...files, [read(deep(0))]: { text: '' } })
  await openFile('README.md')
  const saved = localStorage.getItem('gouda.editor.tabs.w1')!
  expect(new TextEncoder().encode(saved).length).toBeLessThanOrEqual(32 * 1024)
  const { files: kept, active } = JSON.parse(saved) as { files: Array<{ path: string }>; active: string }
  expect(active).toBe('README.md')
  expect(kept.at(-1)).toEqual({ path: 'README.md', ephemeral: true })
  expect(kept[0]!.path).not.toBe(deep(0))
})

test('⌘W closes the active tab only while the Editor has focus', async () => {
  mountShell(files, { app: true })
  await waitFor(() => expect(screen.getByTitle('Editor').hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByTitle('Editor'))
  await openFile('README.md')
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  fireEvent.dblClick(tab('a.ts'))
  ;(document.activeElement as HTMLElement | null)?.blur()
  fireEvent.keyDown(window, { key: 'w', metaKey: true })
  expect(tabNames()).toEqual(['a.ts'])
  row('a.ts').focus()
  fireEvent.keyDown(window, { key: 'w', metaKey: true })
  await waitFor(() => expect(tabNames()).toEqual([]))
})

test('⌘W from the native menu closes the focused Editor tab', async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  mountShell(files, { app: true })
  await waitFor(() => expect(menu.handler).not.toBeNull())
  menu.handler!({ payload: 'editor' })
  await openFile('README.md')
  codeEditor().view.contentDOM.focus()
  menu.handler!({ payload: 'close-session' })
  await waitFor(() => expect(tabNames()).toEqual([]))
})

const marked = () => markedLines(codeEditor().view.state).map(({ line }) => line)
const bars = () => [...document.querySelectorAll<HTMLElement>('.cm-line-markers .cm-gutterElement:not([style*="hidden"]) .cm-line-marker-bar')]

const text3 = 'one\ntwo\nthree\n'

test('uncommitted lines are marked in the gutter for the text on screen', async () => {
  const fake = await mountEditor({ ...files, [read('README.md')]: { text: text3 }, [markers('README.md', text3)]: uncommitted(text3, [2, 3]) })
  await openFile('README.md')
  await waitFor(() => expect(marked()).toEqual([2, 3]))
  expect(bars().map((bar) => bar.dataset.kind)).toEqual(['uncommitted', 'uncommitted'])
  expect(reads(fake.calls, markers('README.md', text3))).toHaveLength(1)
})

test('an edit clears the markers, and the save asks again for the saved text', async () => {
  const saved = 'one\ntwo!\nthree\n'
  const fake = await mountEditor({
    ...files,
    [read('README.md')]: { text: text3 },
    [markers('README.md', text3)]: uncommitted(text3, [3, 3]),
    [markers('README.md', saved)]: uncommitted(saved, [2, 3]),
  })
  await openFile('README.md')
  await waitFor(() => expect(marked()).toEqual([3]))
  codeEditor().type('!', 7)
  expect(marked()).toEqual([])
  codeEditor().save()
  await waitFor(() => expect(marked()).toEqual([2, 3]))
  expect(writes(fake.calls)).toHaveLength(1)
})

test('undoing back to the saved text asks for its markers again', async () => {
  const fake = await mountEditor({ ...files, [read('README.md')]: { text: text3 }, [markers('README.md', text3)]: uncommitted(text3, [1, 1]) })
  await openFile('README.md')
  await waitFor(() => expect(marked()).toEqual([1]))
  codeEditor().type('x', 0)
  expect(marked()).toEqual([])
  codeEditor().setText(text3)
  await waitFor(() => expect(marked()).toEqual([1]))
  expect(reads(fake.calls, markers('README.md', text3))).toHaveLength(2)
  expect(writes(fake.calls)).toEqual([])
})

test('markers for a revision the file no longer has are not shown', async () => {
  await mountEditor({ ...files, [read('README.md')]: { text: text3 }, [markers('README.md', text3)]: { revision: null, markers: [] } satisfies LineMarkers })
  await openFile('README.md')
  await waitFor(() => expect(codeEditor().text()).toBe(text3))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(marked()).toEqual([])
})

test('a markers answer that arrives after an edit is dropped', async () => {
  const fake = await mountEditor({ ...files, [read('README.md')]: { text: text3 }, [markers('README.md', text3)]: uncommitted(text3, [1, 3]) })
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const get = fake.api.get.bind(fake.api)
  fake.api.get = async <T,>(path: string) => {
    const answer = await get<T>(path)
    if (path.includes('/line-markers')) await held
    return answer
  }
  await openFile('README.md')
  await waitFor(() => expect(reads(fake.calls, markers('README.md', text3))).toHaveLength(1))
  codeEditor().type('x', 0)
  release()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(marked()).toEqual([])
})

test('coming back to an open file asks for its markers again', async () => {
  const fake = await mountEditor({
    ...files,
    [markers('README.md', '# Alpha\n')]: uncommitted('# Alpha\n', [1, 1]),
    [markers('src/a.ts', 'export const a = 1\n')]: uncommitted('export const a = 1\n'),
  })
  await openFile('README.md')
  await waitFor(() => expect(marked()).toEqual([1]))
  fireEvent.click(row('src'))
  await openFile('src/a.ts')
  await waitFor(() => expect(reads(fake.calls, markers('src/a.ts', 'export const a = 1\n'))).toHaveLength(1))
  expect(marked()).toEqual([])
  await openFile('README.md')
  await waitFor(() => expect(reads(fake.calls, markers('README.md', '# Alpha\n'))).toHaveLength(2))
  expect(marked()).toEqual([1])
})

test('a CRLF file is hashed with its own line endings', async () => {
  const crlf = 'one\r\ntwo\r\n'
  await mountEditor({ ...files, [read('README.md')]: { text: crlf }, [markers('README.md', crlf)]: uncommitted(crlf, [2, 2]) })
  await openFile('README.md')
  await waitFor(() => expect(marked()).toEqual([2]))
})

const status = { branch: 'checkout', dirty: false, modified: 0, untracked: 0, ahead: 1, behind: 0, upstream: null, operation: null, conflicted: 0 }

test('pull request and uncommitted lines get lanes of their own', async () => {
  await mountEditor({
    ...files,
    [read('README.md')]: { text: text3 },
    [markers('README.md', text3)]: {
      revision: sha(text3),
      markers: [{ kind: 'uncommitted', ranges: [{ from: 2, to: 3 }] }, { kind: 'pull-request', ranges: [{ from: 1, to: 2 }] }],
    } satisfies LineMarkers,
  })
  await openFile('README.md')
  await waitFor(() => expect(markedLines(codeEditor().view.state).map(({ kinds }) => kinds)).toEqual([['pull-request'], ['pull-request', 'uncommitted'], ['uncommitted']]))
  const titles = [...document.querySelectorAll<HTMLElement>('.cm-line-markers .cm-gutterElement:not([style*="hidden"]) .cm-line-marker')].map((m) => m.title)
  expect(titles).toEqual(['Pull request', 'Pull request, Uncommitted', 'Uncommitted'])
  expect(bars().map((bar) => bar.dataset.kind)).toEqual(['pull-request', 'pull-request', 'uncommitted', 'uncommitted'])
})

test("a git status change in the worktree asks for the open file's markers again", async () => {
  const fake = await mountEditor({ ...files, [read('README.md')]: { text: text3 }, [markers('README.md', text3)]: uncommitted(text3, [1, 3]) })
  await openFile('README.md')
  await waitFor(() => expect(marked()).toEqual([1, 2, 3]))
  fake.routes[markers('README.md', text3)] = { revision: sha(text3), markers: [{ kind: 'pull-request', ranges: [{ from: 2, to: 2 }] }] } satisfies LineMarkers
  fake.emit('git:status', { worktreeId: 'other', status })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(reads(fake.calls, markers('README.md', text3))).toHaveLength(1)
  fake.emit('git:status', { worktreeId: 'w1', status })
  await waitFor(() => expect(marked()).toEqual([2]))
  expect(reads(fake.calls, markers('README.md', text3))).toHaveLength(2)
})

test('a git status change leaves an edited file without markers until it is saved', async () => {
  const fake = await mountEditor({ ...files, [read('README.md')]: { text: text3 }, [markers('README.md', text3)]: uncommitted(text3, [1, 1]) })
  await openFile('README.md')
  await waitFor(() => expect(marked()).toEqual([1]))
  codeEditor().type('x', 0)
  fake.emit('git:status', { worktreeId: 'w1', status })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(marked()).toEqual([])
  expect(reads(fake.calls, markers('README.md', text3))).toHaveLength(1)
})

test('open folders stay open across a tool switch', async () => {
  await mountEditor(files)
  fireEvent.click(await waitFor(() => row('src')))
  await waitFor(() => expect(row('a.ts')).toBeTruthy())
  await openTool('Context')
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Files' })).toBeNull())
  await openTool('Editor')
  await waitFor(() => expect(row('a.ts')).toBeTruthy())
  expect(row('src').getAttribute('aria-expanded')).toBe('true')
})

test('the sidebar collapses to a rail, and stays collapsed on this device', async () => {
  await mountEditor(files)
  await waitFor(() => expect(row('README.md')).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Hide sidebar' }))
  expect(screen.queryByRole('region', { name: 'Files' })).toBeNull()
  expect(screen.queryByRole('tablist', { name: 'Sidebar' })).toBeNull()
  cleanup()

  await mountEditor(files)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Show sidebar' })).toBeTruthy())
  expect(screen.queryByRole('region', { name: 'Files' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }))
  await waitFor(() => expect(row('README.md')).toBeTruthy())
  expect(screen.getByRole('button', { name: 'Hide sidebar' })).toBeTruthy()
})

test("the rail's Search button shows the sidebar on the Search tab", async () => {
  localStorage.setItem('gouda.editor.sidebarCollapsed', 'true')
  await mountEditor(files)
  fireEvent.click(await screen.findByRole('button', { name: 'Search' }))
  expect(screen.getByRole('tab', { name: 'Search' }).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('searchbox', { name: 'Search in files' })).toBeTruthy()
})
