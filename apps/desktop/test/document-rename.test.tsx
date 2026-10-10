import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, expect, test } from 'vitest'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { AUTOSAVE_MS, createDocumentPool } from '@gouda/ui/code-editor/document.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'

afterEach(cleanup)

function setup() {
  const saves: Array<{ to: string; text: string }> = []
  const pool = createDocumentPool()
  const source = (path: string) => ({ path, save: async (text: string) => void saves.push({ to: path, text }) })
  return { pool, saves, source, open: (path: string, text: string) => pool.open(path, { text, ...source(path) }) }
}

test('a renamed document keeps its text and undo history under the new key, and saves to the new path', async () => {
  const { pool, saves, source, open } = setup()
  const doc = open('a.ts', 'const a = 1\n')
  const [current, setCurrent] = createSignal(doc)
  render(() => <CodeEditor document={current()} label="Code" />)
  codeEditor().type('edited ', 0)

  expect(pool.rename('a.ts', 'b.ts', source('b.ts'))).toBe(doc)
  setCurrent(pool.get('b.ts')!)
  expect(pool.get('a.ts')).toBeUndefined()
  expect(doc.key).toBe('b.ts')
  expect(doc.path).toBe('b.ts')
  expect(codeEditor().text()).toBe('edited const a = 1\n')
  await doc.flush()
  expect(saves).toEqual([{ to: 'b.ts', text: 'edited const a = 1\n' }])
  codeEditor().press('z')
  expect(codeEditor().text()).toBe('const a = 1\n')
})

test('the grammar follows a changed extension', async () => {
  const { pool, source, open } = setup()
  const doc = open('notes.txt', 'const a = 1\n')
  render(() => <CodeEditor document={doc} label="Code" />)
  expect(codeEditor().language()).toBeNull()
  pool.rename('notes.txt', 'notes.ts', source('notes.ts'))
  await waitFor(() => expect(codeEditor().language()).toBe('typescript'))
})

test('a rename takes the place of a document already at the new key, and renaming nothing changes nothing', () => {
  const { pool, source, open } = setup()
  const moved = open('a.ts', 'a\n')
  open('b.ts', 'stale\n')
  pool.rename('a.ts', 'b.ts', source('b.ts'))
  expect(pool.get('b.ts')).toBe(moved)
  expect(pool.keys()).toEqual(['b.ts'])
  expect(pool.rename('missing.ts', 'c.ts', source('c.ts'))).toBeUndefined()
  expect(pool.keys()).toEqual(['b.ts'])
})

test('the document a rename takes the place of never saves its stale text over the renamed file', async () => {
  const { pool, saves, source, open } = setup()
  open('a.ts', 'a\n')
  const stale = open('b.ts', 'b\n')
  render(() => <CodeEditor document={stale} label="Code" />)
  codeEditor().type('stale ', 0)
  pool.rename('a.ts', 'b.ts', source('b.ts'))
  await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_MS + 200))
  await stale.flush()
  expect(saves).toEqual([])
})
