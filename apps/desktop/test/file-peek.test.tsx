import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord } from '@gouda/plugin-agents/contract/events.ts'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { mountShell } from './editor-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const session: Session = {
  id: 's1', worktreeId: 'w1', title: 'Report', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null,
}

const MESSAGE = [
  'I drafted the query in /private/tmp/scratch/query.sql and touched `/code/alpha/src/a.ts:12`.',
  '',
  '```',
  '/code/alpha/in-a-block.ts',
  '```',
  '',
  'See [the docs](https://example.com/docs), [the plan](/tmp/plan.md) and https://example.com/raw.',
].join('\n')

const said = (text: string): AgentEventRecord[] => [
  { sessionId: 's1', seq: 1, at: 0, event: { type: 'user_message', text: 'write a report' } },
  { sessionId: 's1', seq: 2, at: 0, event: { type: 'assistant_message', text } },
]

const peekPath = (path: string) => `/v1/worktrees/w1/editor/local-file?path=${encodeURIComponent(path)}`
const file = (path: string, text: string, inWorktree: string | null = null): LocalFile => ({
  path, realPath: path, text, size: text.length, mtime: 0, inWorktree,
})

function mount(routes: Record<string, unknown> = {}) {
  return mountShell({
    '/v1/sessions': [session],
    '/v1/sessions/s1/events': said(MESSAGE),
    '/v1/sessions/s1/commands': [],
    [peekPath('/private/tmp/scratch/query.sql')]: file('/private/tmp/scratch/query.sql', 'select 1;\n'),
    ...routes,
  })
}

const links = () => [...document.querySelectorAll<HTMLElement>('.agent-text a')]
const fileLink = (path: string) => links().find((a) => a.dataset.path === path)!
const peek = () => within(screen.getByRole('complementary', { name: 'File peek' }))

test('absolute paths in text, inline code and markdown links become file links; code blocks and web links stay as they are', async () => {
  mount()
  await waitFor(() => expect(links().length).toBeGreaterThan(0))
  expect(links().map((a) => [a.textContent, a.dataset.path ?? null])).toEqual([
    ['/private/tmp/scratch/query.sql', '/private/tmp/scratch/query.sql'],
    ['/code/alpha/src/a.ts:12', '/code/alpha/src/a.ts'],
    ['the docs', null],
    ['the plan', '/tmp/plan.md'],
    ['https://example.com/raw', null],
  ])
  expect(fileLink('/code/alpha/src/a.ts').closest('code')).toBeTruthy()
  expect(fileLink('/code/alpha/src/a.ts').dataset.line).toBe('12')
  expect(document.querySelector('.agent-text pre')!.textContent).toContain('/code/alpha/in-a-block.ts')
  expect(document.querySelector('.agent-text pre a')).toBeNull()
})

test('clicking a path opens the peek beside the transcript, read-only and highlighted, with its full path; Close hides it and the composer stays', async () => {
  const fake = mount()
  await waitFor(() => expect(fileLink('/private/tmp/scratch/query.sql')).toBeTruthy())
  expect(fireEvent.click(fileLink('/private/tmp/scratch/query.sql'))).toBe(false)

  await waitFor(() => expect(codeEditor(screen.getByRole('complementary', { name: 'File peek' })).text()).toBe('select 1;\n'))
  expect(fake.calls).toContainEqual({ method: 'GET', path: peekPath('/private/tmp/scratch/query.sql') })
  expect(peek().getByText('/private/tmp/scratch/query.sql')).toBeTruthy()
  const editor = codeEditor(screen.getByRole('complementary', { name: 'File peek' }))
  expect(editor.view.state.readOnly).toBe(true)
  await waitFor(() => expect(editor.language()).toBe('sql'))
  expect(screen.getByRole('complementary', { name: 'File peek' }).closest('.agent-body')!.querySelector('.transcript')).toBeTruthy()

  fireEvent.click(peek().getByTitle('Close'))
  expect(screen.queryByRole('complementary', { name: 'File peek' })).toBeNull()
  const prompt = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  expect(prompt.disabled).toBe(false)
})

test('Copy path puts the full path on the clipboard', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  mount()
  await waitFor(() => expect(fileLink('/private/tmp/scratch/query.sql')).toBeTruthy())
  fireEvent.click(fileLink('/private/tmp/scratch/query.sql'))
  await waitFor(() => expect(peek().getByTitle('Copy path')).toBeTruthy())
  fireEvent.click(peek().getByTitle('Copy path'))
  expect(writeText).toHaveBeenCalledWith('/private/tmp/scratch/query.sql')
})

test('clicking another path replaces the file in the peek', async () => {
  mount({ [peekPath('/tmp/plan.md')]: file('/tmp/plan.md', '# Plan\n') })
  await waitFor(() => expect(fileLink('/private/tmp/scratch/query.sql')).toBeTruthy())
  fireEvent.click(fileLink('/private/tmp/scratch/query.sql'))
  await waitFor(() => expect(codeEditor(screen.getByRole('complementary', { name: 'File peek' })).text()).toBe('select 1;\n'))
  fireEvent.click(fileLink('/tmp/plan.md'))
  await waitFor(() => expect(codeEditor(screen.getByRole('complementary', { name: 'File peek' })).text()).toBe('# Plan\n'))
  expect(peek().getByText('/tmp/plan.md')).toBeTruthy()
})

test.each([
  ['a missing', new ApiError(404, 'not_found', 'File not found.'), 'File not found.'],
  ['a binary', new ApiError(422, 'unsupported_text', 'This file is binary or not UTF-8 text.'), 'This file is binary or not UTF-8 text.'],
  ['an oversized', new ApiError(422, 'file_too_large', 'This file is over 1 MiB, too large to show.'), 'This file is over 1 MiB, too large to show.'],
  ['an unreadable', new ApiError(403, 'unreadable', "You don't have permission to read this file."), "You don't have permission to read this file."],
])('%s file shows why instead of its contents', async (_name, error, message) => {
  mount({ [peekPath('/private/tmp/scratch/query.sql')]: error })
  await waitFor(() => expect(fileLink('/private/tmp/scratch/query.sql')).toBeTruthy())
  fireEvent.click(fileLink('/private/tmp/scratch/query.sql'))
  await waitFor(() => expect(peek().getByText(message)).toBeTruthy())
  expect(peek().getByText('/private/tmp/scratch/query.sql')).toBeTruthy()
  expect(screen.getByRole('complementary', { name: 'File peek' }).querySelector('.cm-editor')).toBeNull()
})

test('web links open in the browser and never navigate the app', async () => {
  const open = vi.fn()
  vi.stubGlobal('open', open)
  mount()
  await waitFor(() => expect(links().length).toBeGreaterThan(0))
  const docs = links().find((a) => a.textContent === 'the docs')!
  expect(fireEvent.click(docs)).toBe(false)
  expect(open).toHaveBeenCalledWith('https://example.com/docs', '_blank', 'noopener')
})
