import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord, AgentToolCall } from '@gouda/plugin-agents/contract/events.ts'
import type { EditorFiles, LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { E, listing, mountShell, read } from './editor-support.tsx'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

const session: Session = {
  id: 's1', worktreeId: 'w1', title: 'Report', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null,
}

const TEXT = 'one\ntwo\nthree\nfour\nfive\n'

const records = (text: string, tools: AgentToolCall[] = []): AgentEventRecord[] => [
  { sessionId: 's1', seq: 1, at: 0, event: { type: 'user_message', text: 'look around' } },
  ...tools.map((tool, i): AgentEventRecord => ({ sessionId: 's1', seq: 2 + i, at: 0, event: { type: 'tool', tool } })),
  { sessionId: 's1', seq: 99, at: 0, event: { type: 'assistant_message', text } },
]

const peekPath = (path: string) => `/v1/worktrees/w1/editor/local-file?path=${encodeURIComponent(path)}`
const file = (path: string, inWorktree: string | null, relativePath?: string): LocalFile => ({
  path, realPath: path, text: TEXT, size: TEXT.length, mtime: 0, inWorktree, ...(relativePath && { relativePath }),
})

function mount(text: string, tools: AgentToolCall[] = [], routes: Record<string, unknown> = {}) {
  return mountShell({
    '/v1/sessions': [session],
    '/v1/sessions/s1/events': records(text, tools),
    '/v1/sessions/s1/commands': [],
    [`${E}/files`]: { files: ['src/a.ts', 'docs/plan.md', 'Makefile'] } satisfies EditorFiles,
    [peekPath('/code/alpha/src/a.ts')]: file('/code/alpha/src/a.ts', 'w1', 'src/a.ts'),
    ...routes,
  })
}

const links = () => [...document.querySelectorAll<HTMLElement>('.agent-text a')]
const peekPanel = () => screen.getByRole('complementary', { name: 'File peek' })
const peek = () => within(peekPanel())
const highlighted = () => [...peekPanel().querySelectorAll('.cm-line.cm-line-range')].map((line) => line.textContent)

test('worktree-relative paths are linked only when the worktree has that file', async () => {
  mount('Look at `src/a.ts:3-4`, src/missing.ts, ./docs/plan.md and the Makefile.')
  await waitFor(() => expect(links().length).toBe(3))
  expect(links().map((a) => [a.textContent, a.dataset.path, a.dataset.line ?? null, a.dataset.endLine ?? null])).toEqual([
    ['src/a.ts:3-4', '/code/alpha/src/a.ts', '3', '4'],
    ['./docs/plan.md', '/code/alpha/docs/plan.md', null, null],
    ['Makefile', '/code/alpha/Makefile', null, null],
  ])
  expect(document.querySelector('.agent-text')!.textContent).toContain('src/missing.ts')
})

test('raw links in the text cannot smuggle a peek target past their href', async () => {
  mount('See <a href="#" data-path="/etc/passwd">src/a.ts</a> and <a href="/code/alpha/src/a.ts" data-line="4" data-end-line="5">a.ts</a>.')
  await waitFor(() => expect(links().length).toBe(2))
  expect(links().map((a) => [a.textContent, a.dataset.path ?? null, a.dataset.line ?? null, a.dataset.endLine ?? null])).toEqual([
    ['src/a.ts', null, null, null],
    ['a.ts', '/code/alpha/src/a.ts', null, null],
  ])
  fireEvent.click(links()[0]!)
  expect(screen.queryByRole('complementary', { name: 'File peek' })).toBeNull()
})

test('a line range opens the peek with those lines highlighted, and they stay highlighted through a reload', async () => {
  const fake = mount('Look at `src/a.ts:3-4`.')
  await waitFor(() => expect(links().length).toBe(1))
  fireEvent.click(links()[0]!)
  await waitFor(() => expect(codeEditor(peekPanel()).text()).toBe(TEXT))
  await waitFor(() => expect(highlighted()).toEqual(['three', 'four']))

  fake.routes[peekPath('/code/alpha/src/a.ts')] = { ...file('/code/alpha/src/a.ts', 'w1', 'src/a.ts'), text: `zero\n${TEXT}` }
  fireEvent.click(peek().getByTitle('Reload'))
  await waitFor(() => expect(codeEditor(peekPanel()).text()).toBe(`zero\n${TEXT}`))
  expect(highlighted()).toEqual(['two', 'three'])
})

test('a single line highlights just that line, and no suffix highlights nothing', async () => {
  mount('See /code/alpha/src/a.ts:2 and /private/tmp/q.sql', [], { [peekPath('/private/tmp/q.sql')]: file('/private/tmp/q.sql', null) })
  await waitFor(() => expect(links().length).toBe(2))
  fireEvent.click(links()[0]!)
  await waitFor(() => expect(highlighted()).toEqual(['two']))
  fireEvent.click(links()[1]!)
  await waitFor(() => expect(peek().getByText('/private/tmp/q.sql')).toBeTruthy())
  await waitFor(() => expect(codeEditor(peekPanel()).text()).toBe(TEXT))
  expect(highlighted()).toEqual([])
})

test('Read, Write and Edit rows link their file; Bash and Grep rows stay plain', async () => {
  mount('Done.', [
    { id: 't1', title: 'Read src/a.ts', kind: 'read', status: 'completed', path: '/code/alpha/src/a.ts', filePath: '/code/alpha/src/a.ts', line: 3, output: 'three' },
    { id: 't2', title: 'Write /private/tmp/q.sql', kind: 'edit', status: 'completed', path: '/private/tmp/q.sql', filePath: '/private/tmp/q.sql' },
    { id: 't3', title: 'npm test', kind: 'execute', status: 'completed', path: 'npm test', output: 'ok' },
    { id: 't4', title: 'grep todo', kind: 'search', status: 'completed', path: 'todo' },
  ])
  const rows = await waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('.tool-row')]
    expect(found).toHaveLength(4)
    return found
  })
  expect(rows.map((row) => row.querySelector<HTMLElement>('.subject a.file-link')?.dataset.path ?? null)).toEqual([
    '/code/alpha/src/a.ts', '/private/tmp/q.sql', null, null,
  ])
  expect(rows[0]!.querySelector('.subject')!.textContent).toBe('src/a.ts')
  expect(rows[2]!.querySelector('.subject')!.textContent).toBe('npm test')

  expect(fireEvent.click(rows[0]!.querySelector('a')!)).toBe(false)
  await waitFor(() => expect(highlighted()).toEqual(['three']))
  expect(document.querySelector('.tool-detail')).toBeNull()
})

test('Open in editor shows for files in the selected worktree and opens the Editor at the line', async () => {
  mount('See src/a.ts:4', [], {
    [`${E}/list?path=`]: listing(['src', true]),
    [`${E}/list?path=src`]: listing(['a.ts']),
    [read('src/a.ts')]: { text: TEXT },
  })
  await waitFor(() => expect(links().length).toBe(1))
  fireEvent.click(links()[0]!)
  await waitFor(() => expect(codeEditor(peekPanel()).text()).toBe(TEXT))
  fireEvent.click(peek().getByTitle('Open in editor'))
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Contents of src/a.ts' })).toBeTruthy())
  expect(screen.getByTitle('Editor').hasAttribute('data-active')).toBe(true)
  await waitFor(() => expect(codeEditor(document, 'Contents of src/a.ts').selection().head).toBe('one\ntwo\nthree\n'.length))
})

test.each([
  ['outside any worktree', file('/private/tmp/q.sql', null)],
  ['in another worktree', file('/private/tmp/q.sql', 'w2', 'q.sql')],
])('Open in editor is hidden for a file %s', async (_name, shown) => {
  mount('See /private/tmp/q.sql', [], { [peekPath('/private/tmp/q.sql')]: shown })
  await waitFor(() => expect(links().length).toBe(1))
  fireEvent.click(links()[0]!)
  await waitFor(() => expect(codeEditor(peekPanel()).text()).toBe(TEXT))
  expect(peek().queryByTitle('Open in editor')).toBeNull()
})
