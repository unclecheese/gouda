import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { createSignal, Show } from 'solid-js'
import { afterEach, expect, test, vi } from 'vitest'
import { CodeEditor, type CodeViewState } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { AUTOSAVE_MS, createDocumentPool } from '@gouda/ui/code-editor/document.ts'
import { MAX_HIGHLIGHT_CHARACTERS } from '@gouda/ui/code-editor/language.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'

vi.mock('@gouda/ui/code-editor/language.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@gouda/ui/code-editor/language.ts')>()
  const { throwingGrammar } = await import('@gouda/ui/code-editor/testing.ts')
  return { ...actual, languageFor: async (path: string, characters?: number) => (path.endsWith('.boom') ? throwingGrammar() : actual.languageFor(path, characters)) }
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

function setup(texts: Record<string, string> = { 'a.ts': 'const a = 1\n', 'b.md': '# B\n' }) {
  const saves: Array<{ key: string; text: string }> = []
  let failing = false
  const pool = createDocumentPool()
  const open = (key: string) =>
    pool.open(key, {
      text: texts[key]!,
      path: key,
      save: async (text) => {
        if (failing) throw new Error('Disk full')
        saves.push({ key, text })
      },
    })
  const [current, setCurrent] = createSignal(open(Object.keys(texts)[0]!))
  const [shown, setShown] = createSignal(true)
  render(() => <Show when={shown()}><CodeEditor document={current()} label="Code" /></Show>)
  return { pool, saves, open, current, show: (key: string) => setCurrent(open(key)), unmount: () => setShown(false), fail: (on: boolean) => (failing = on) }
}

test('the editor shows the document, labelled', () => {
  setup()
  expect(codeEditor().text()).toBe('const a = 1\n')
  expect(codeEditor(document, 'Code').view.contentDOM.getAttribute('aria-label')).toBe('Code')
})

test('an edit saves itself once typing pauses for 1.5s', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const { saves, current } = setup()
  codeEditor().type('x', 0)
  vi.advanceTimersByTime(AUTOSAVE_MS - 100)
  codeEditor().type('y', 1)
  vi.advanceTimersByTime(AUTOSAVE_MS - 100)
  expect(saves).toEqual([])
  expect(current().dirty()).toBe(true)
  vi.advanceTimersByTime(100)
  await vi.waitFor(() => expect(current().dirty()).toBe(false))
  expect(saves).toEqual([{ key: 'a.ts', text: 'xyconst a = 1\n' }])
})

test('⌘S and blur save at once', async () => {
  const { saves } = setup()
  codeEditor().type('1')
  codeEditor().save()
  await waitFor(() => expect(saves.map((s) => s.text)).toEqual(['1const a = 1\n']))
  codeEditor().type('2')
  codeEditor().blur()
  await waitFor(() => expect(saves.map((s) => s.text)).toEqual(['1const a = 1\n', '12const a = 1\n']))
})

test('undoing back to the saved text is clean and saves nothing', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const { saves, current } = setup()
  codeEditor().type('x', 0)
  codeEditor().setText('const a = 1\n')
  expect(current().dirty()).toBe(false)
  vi.advanceTimersByTime(AUTOSAVE_MS * 2)
  await current().flush()
  expect(saves).toEqual([])
})

test('switching documents saves the one left, and coming back keeps its text and undo history', async () => {
  const { saves, show, current } = setup()
  codeEditor().type('edited ', 0)
  show('b.md')
  expect(codeEditor().text()).toBe('# B\n')
  await waitFor(() => expect(saves).toEqual([{ key: 'a.ts', text: 'edited const a = 1\n' }]))
  show('a.ts')
  expect(codeEditor().text()).toBe('edited const a = 1\n')
  codeEditor().press('z')
  expect(codeEditor().text()).toBe('const a = 1\n')
  expect(current().dirty()).toBe(true)
})

test('closing the editor saves what is on screen', async () => {
  const { saves, unmount } = setup()
  codeEditor().type('bye ', 0)
  unmount()
  await waitFor(() => expect(saves).toEqual([{ key: 'a.ts', text: 'bye const a = 1\n' }]))
})

test('a failed save keeps the document dirty with the reason, and the next save clears it', async () => {
  const { saves, current, fail } = setup()
  fail(true)
  codeEditor().type('x', 0)
  await expect(current().flush()).rejects.toThrow('Disk full')
  expect(current().dirty()).toBe(true)
  expect(current().error()).toBe('Disk full')
  fail(false)
  await current().flush()
  expect(saves).toEqual([{ key: 'a.ts', text: 'xconst a = 1\n' }])
  expect(current().error()).toBeNull()
})

test('edits made while a save is in flight are saved after it', async () => {
  let release!: () => void
  const writes: string[] = []
  const pool = createDocumentPool()
  const doc = pool.open('slow', { text: 'a', save: (text) => new Promise<void>((resolve) => { writes.push(text); release = resolve }) })
  render(() => <CodeEditor document={doc} label="Code" />)
  codeEditor().type('b', 1)
  const first = doc.flush()
  codeEditor().type('c', 2)
  const second = doc.flush()
  release()
  await first
  await waitFor(() => expect(writes).toEqual(['ab', 'abc']))
  release()
  await second
  expect(doc.dirty()).toBe(false)
})

test('replace with expectedText only lands when the text still matches, and stays undoable', () => {
  const { current } = setup()
  expect(current().replace('select 1', { expectedText: 'something else' })).toBe(false)
  expect(codeEditor().text()).toBe('const a = 1\n')
  expect(current().replace('select 1', { expectedText: 'const a = 1\n' })).toBe(true)
  expect(codeEditor().text()).toBe('select 1')
  expect(current().dirty()).toBe(true)
  codeEditor().press('z')
  expect(codeEditor().text()).toBe('const a = 1\n')
})

test('replace as saved reloads the text without making it dirty, even off screen', async () => {
  const { current, open, saves, show } = setup()
  const hidden = open('b.md')
  hidden.replace('# Reloaded\n', { saved: true })
  expect(hidden.dirty()).toBe(false)
  expect(current().replace('reloaded\n', { saved: true })).toBe(true)
  expect(current().dirty()).toBe(false)
  show('b.md')
  expect(codeEditor().text()).toBe('# Reloaded\n')
  await Promise.all([current().flush(), hidden.flush()])
  expect(saves).toEqual([])
})

test('saved is the text as opened, then as last saved or reloaded', async () => {
  const { current } = setup()
  const doc = current()
  expect(doc.saved().toString()).toBe('const a = 1\n')
  codeEditor().type('x', 0)
  expect(doc.saved().toString()).toBe('const a = 1\n')
  await doc.flush()
  expect(doc.saved().toString()).toBe('xconst a = 1\n')
  doc.replace('reloaded\n', { saved: true })
  expect(doc.saved().toString()).toBe('reloaded\n')
  expect(doc.saved()).toBe(doc.state.doc)
})

test('CRLF line endings are kept on save', async () => {
  const { saves, current } = setup({ 'win.txt': 'one\r\ntwo\r\n' })
  codeEditor().type('0', 0)
  await current().flush()
  expect(saves).toEqual([{ key: 'win.txt', text: '0one\r\ntwo\r\n' }])
})

test('a known file type gets its grammar, and a pool close saves then forgets', async () => {
  const { pool, saves } = setup()
  await waitFor(() => expect(codeEditor().language()).toBe('typescript'))
  codeEditor().type('// ', 0)
  await pool.close('a.ts')
  expect(saves).toEqual([{ key: 'a.ts', text: '// const a = 1\n' }])
  expect(pool.get('a.ts')).toBeUndefined()
})

test('a pool forget drops a dirty document without saving it, then or later', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const { pool, saves, current, unmount } = setup()
  const doc = current()
  codeEditor().type('gone ', 0)
  pool.forget('a.ts')
  expect(pool.get('a.ts')).toBeUndefined()
  vi.advanceTimersByTime(AUTOSAVE_MS * 2)
  codeEditor().blur()
  unmount()
  await doc.flush()
  await doc.save()
  expect(saves).toEqual([])
  expect(pool.open('a.ts', { text: 'fresh\n', save: async () => {} }).text()).toBe('fresh\n')
})

test('a text replaced past the grammar cap drops its grammar, and gets it back once it fits', async () => {
  const { current } = setup()
  await waitFor(() => expect(codeEditor().language()).toBe('typescript'))
  current().replace(`const a = '${'x'.repeat(MAX_HIGHLIGHT_CHARACTERS)}'\n`, { saved: true })
  await waitFor(() => expect(codeEditor().language()).toBeNull())
  current().replace('const a = 2\n', { saved: true })
  await waitFor(() => expect(codeEditor().language()).toBe('typescript'))
})

test('a grammar that throws while parsing leaves the file as plain text', async () => {
  const { current } = setup({ 'broken.boom': 'one\ntwo\n' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(codeEditor().language()).toBeNull()
  codeEditor().type('zero\n', 0)
  expect(codeEditor().text()).toBe('zero\none\ntwo\n')
  expect(current().replace('three\n', { saved: true })).toBe(true)
  expect(codeEditor().text()).toBe('three\n')
})

/** Spies on CodeMirror's scroll effect, reached through the mounted view since only the UI package depends on CodeMirror. */
const spyOnScroll = () => vi.spyOn(codeEditor().view.constructor as unknown as { scrollIntoView(pos: number, options: object): unknown }, 'scrollIntoView')

test('revealing a line puts the cursor at its start and scrolls it to the middle', () => {
  const { current } = setup({ 'a.ts': 'one\ntwo\nthree\n' })
  const scroll = spyOnScroll()
  current().revealLine(3)
  expect(codeEditor().selection()).toEqual({ anchor: 8, head: 8 })
  expect(scroll).toHaveBeenLastCalledWith(8, { y: 'center' })
  current().revealLine(99)
  expect(codeEditor().selection().head).toBe(14)
  scroll.mockRestore()
})

test('a line revealed in a document off screen scrolls into view once it is shown', async () => {
  const { open, show } = setup({ 'a.ts': 'a\n', 'b.md': '# B\n\nbody\n' })
  const scroll = spyOnScroll()
  open('b.md').revealLine(3)
  expect(scroll).not.toHaveBeenCalled()
  show('b.md')
  await waitFor(() => expect(scroll).toHaveBeenCalledWith(5, { y: 'center' }))
  expect(codeEditor().selection()).toEqual({ anchor: 5, head: 5 })
  scroll.mockRestore()
})

test('a revealed line wins over where the reader last was', async () => {
  const pool = createDocumentPool()
  const open = (key: string, text: string) => pool.open(key, { text, save: async () => {} })
  const states = new Map<string, CodeViewState>([['b', { anchor: 1, head: 2, scrollTop: 0 }]])
  const [current, setCurrent] = createSignal(open('a', 'a'))
  render(() => <CodeEditor document={current()} label="Code" viewState={states} />)
  open('b', 'one\ntwo\n').revealLine(2)
  setCurrent(open('b', 'one\ntwo\n'))
  await waitFor(() => expect(codeEditor().selection()).toEqual({ anchor: 4, head: 4 }))
})

test('a view state store keeps where the reader was in each document, clamped to the text on return', () => {
  const pool = createDocumentPool()
  const open = (key: string, text: string) => pool.open(key, { text, save: async () => {} })
  const states = new Map<string, CodeViewState>()
  const [current, setCurrent] = createSignal(open('a', 'abcdefgh'))
  const [shown, setShown] = createSignal(true)
  render(() => <Show when={shown()}><CodeEditor document={current()} label="Code" viewState={states} /></Show>)
  codeEditor().select(2, 5)
  setCurrent(open('b', 'b'))
  expect(states.get('a')).toEqual({ anchor: 2, head: 5, scrollTop: 0 })
  states.set('a', { anchor: 40, head: 7, scrollTop: 0 })
  setCurrent(open('a', 'abcdefgh'))
  expect(codeEditor().selection()).toEqual({ anchor: 8, head: 7 })
  codeEditor().select(1)
  setShown(false)
  expect(states.get('a')).toEqual({ anchor: 1, head: 1, scrollTop: 0 })
})

test('a document opened with unsaved text is dirty but holds it until an edit or ⌘S', async () => {
  const saves: string[] = []
  const pool = createDocumentPool()
  const doc = pool.open('a.ts', { text: 'mine\n', saved: 'disk\n', save: async (text) => void saves.push(text) })
  render(() => <CodeEditor document={doc} label="Code" />)
  expect(codeEditor().text()).toBe('mine\n')
  expect(doc.saved().toString()).toBe('disk\n')
  expect(doc.dirty()).toBe(true)
  expect(doc.held()).toBe(true)
  codeEditor().blur()
  await doc.flush()
  expect(saves).toEqual([])
  codeEditor().save()
  await waitFor(() => expect(doc.dirty()).toBe(false))
  expect(saves).toEqual(['mine\n'])
  expect(doc.held()).toBe(false)
})

test('an edit lets go of held text, and the edit saves itself as usual', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const saves: string[] = []
  const doc = createDocumentPool().open('a.ts', { text: 'mine\n', saved: 'disk\n', save: async (text) => void saves.push(text) })
  render(() => <CodeEditor document={doc} label="Code" />)
  vi.advanceTimersByTime(AUTOSAVE_MS * 2)
  expect(saves).toEqual([])
  codeEditor().type('!', 0)
  expect(doc.held()).toBe(false)
  vi.advanceTimersByTime(AUTOSAVE_MS)
  await vi.waitFor(() => expect(saves).toEqual(['!mine\n']))
})

test('putting the saved text back lets go of held text without saving', async () => {
  const saves: string[] = []
  const doc = createDocumentPool().open('a.ts', { text: 'one\r\nmine\r\n', saved: 'one\r\ndisk\r\n', save: async (text) => void saves.push(text) })
  render(() => <CodeEditor document={doc} label="Code" />)
  doc.revert()
  expect(codeEditor().text()).toBe('one\r\ndisk\r\n')
  expect(doc.dirty()).toBe(false)
  expect(doc.held()).toBe(false)
  await doc.flush()
  expect(saves).toEqual([])
})

test('onChange hears the text after a typed edit and after a replace, and nothing for a selection', () => {
  const heard: string[] = []
  const pool = createDocumentPool()
  const document = pool.open('a.toml', { text: 'a = 1\n', path: 'a.toml', save: async () => {} })
  render(() => <CodeEditor document={document} label="Code" onChange={(text) => heard.push(text)} />)
  codeEditor().type('# hi\n', 0)
  codeEditor().select(2)
  document.replace('b = 2\n')
  expect(heard).toEqual(['# hi\na = 1\n', 'b = 2\n'])
})
