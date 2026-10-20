import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord, AgentToolCall } from '@gouda/plugin-agents/contract/events.ts'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { useApp, type App } from '../src/state/app.tsx'
import { mountShell, worktree } from './editor-support.tsx'

const opener = vi.hoisted(() => ({ openUrl: vi.fn(), revealItemInDir: vi.fn() }))
vi.mock('@tauri-apps/plugin-opener', () => opener)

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
const peekPanel = () => screen.getByRole('complementary', { name: 'File peek' })
const peek = () => within(peekPanel())
const peekText = () => codeEditor(peekPanel()).text()
const peekReads = (calls: Array<{ method: string; path: string }>, path: string) => calls.filter((c) => c.path === peekPath(path)).length
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

async function openPeek(path: string) {
  await waitFor(() => expect(fileLink(path)).toBeTruthy())
  fireEvent.click(fileLink(path))
  await waitFor(() => expect(peek().getByText(path)).toBeTruthy())
}

let seq = 10
const toolRow = (tool: Partial<AgentToolCall>): AgentEventRecord => ({
  sessionId: 's1', seq: ++seq, at: 0, event: { type: 'tool', tool: { id: `t${seq}`, title: 'Write', kind: 'edit', ...tool } },
})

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

test('Copy contents puts the whole file on the clipboard, and clicking the path copies the path, each saying so', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  mount()
  await openPeek('/private/tmp/scratch/query.sql')
  await waitFor(() => expect(peekText()).toBe('select 1;\n'))

  fireEvent.click(peek().getByRole('button', { name: 'Copy contents' }))
  expect(writeText).toHaveBeenLastCalledWith('select 1;\n')
  await waitFor(() => expect(peek().getByRole('button', { name: 'Copy contents' }).querySelector('svg')!.innerHTML).toContain('M20 6'))

  const pathButton = peek().getByRole('button', { name: 'Copy path' })
  expect(pathButton.title).toBe('/private/tmp/scratch/query.sql')
  fireEvent.click(pathButton)
  expect(writeText).toHaveBeenLastCalledWith('/private/tmp/scratch/query.sql')
  await waitFor(() => expect(pathButton.textContent).toBe('Copied path'))
})

test('opening a file puts focus in it, so ⌘A takes the whole file, and a reload leaves focus where it is', async () => {
  const fake = mount()
  await openPeek('/private/tmp/scratch/query.sql')
  await waitFor(() => expect(peekPanel().querySelector('.cm-content')).toBe(document.activeElement))

  const prompt = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  prompt.focus()
  fake.routes[peekPath('/private/tmp/scratch/query.sql')] = file('/private/tmp/scratch/query.sql', 'select 2;\n')
  fireEvent.click(peek().getByTitle('Reload'))
  await waitFor(() => expect(peekText()).toBe('select 2;\n'))
  await settle()
  expect(document.activeElement).toBe(prompt)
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

test('an image shows fitted in the peek, from its bytes, rather than as text', async () => {
  const revoked: string[] = []
  Object.assign(URL, { createObjectURL: () => 'blob:shot', revokeObjectURL: (url: string) => void revoked.push(url) })
  const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })
  const fake = mount({
    '/v1/sessions/s1/events': said('The screenshot is `/tmp/shot.png`.'),
    [peekPath('/tmp/shot.png')]: { ...file('/tmp/shot.png', ''), size: 4, image: 'image/png' } satisfies LocalFile,
    [`/v1/worktrees/w1/editor/local-image?path=${encodeURIComponent('/tmp/shot.png')}`]: png,
  })
  await openPeek('/tmp/shot.png')
  await waitFor(() => expect(peek().getByRole('img', { name: 'shot.png' }).getAttribute('src')).toBe('blob:shot'))
  expect(peekPanel().querySelector('.cm-editor')).toBeNull()
  expect(fake.calls.filter((c) => c.path.includes('local-image'))).toHaveLength(1)

  fireEvent.click(peek().getByTitle('Close'))
  expect(revoked).toEqual(['blob:shot'])
})

test.each([
  ['a missing', new ApiError(404, 'not_found', 'File not found.'), 'File not found.'],
  ['a binary', new ApiError(422, 'unsupported_text', 'This file is binary or not UTF-8 text.'), 'This file is binary or not UTF-8 text.'],
  ['an oversized', new ApiError(422, 'file_too_large', 'This file is over 1 MiB, too large to show.'), 'This file is over 1 MiB, too large to show.'],
  ['an unreadable', new ApiError(403, 'unreadable', "You don't have permission to read this file."), "You don't have permission to read this file."],
  ['a credential', new ApiError(403, 'sensitive_path', "Gouda doesn't show files from credential folders like ~/.ssh."), "Gouda doesn't show files from credential folders like ~/.ssh."],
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

test("Claude finishing a Write or Edit of the open file reads it again, and Reload reads it on demand", async () => {
  const fake = mount()
  await openPeek('/private/tmp/scratch/query.sql')
  await waitFor(() => expect(peekText()).toBe('select 1;\n'))
  const reads = peekReads(fake.calls, '/private/tmp/scratch/query.sql')

  fake.routes[peekPath('/private/tmp/scratch/query.sql')] = file('/private/tmp/scratch/query.sql', 'select 2;\n')
  fake.emit('agents:event', toolRow({ status: 'running', filePath: '/private/tmp/scratch/query.sql' }))
  fake.emit('agents:event', toolRow({ status: 'completed', filePath: '/private/tmp/scratch/other.sql' }))
  fake.emit('agents:event', toolRow({ kind: 'read', title: 'Read', status: 'completed', filePath: '/private/tmp/scratch/query.sql' }))
  await settle()
  expect(peekReads(fake.calls, '/private/tmp/scratch/query.sql')).toBe(reads)
  expect(peekText()).toBe('select 1;\n')

  fake.emit('agents:event', toolRow({ status: 'completed', filePath: '/private/tmp/scratch/query.sql' }))
  await waitFor(() => expect(peekText()).toBe('select 2;\n'))

  fake.routes[peekPath('/private/tmp/scratch/query.sql')] = file('/private/tmp/scratch/query.sql', 'select 3;\n')
  fireEvent.click(peek().getByTitle('Reload'))
  await waitFor(() => expect(peekText()).toBe('select 3;\n'))
})

test('another worktree’s peek changing leaves this one alone', async () => {
  let app!: App
  const fake = mountShell({
    '/v1/sessions': [session],
    '/v1/sessions/s1/events': said(MESSAGE),
    '/v1/sessions/s1/commands': [],
    [peekPath('/private/tmp/scratch/query.sql')]: file('/private/tmp/scratch/query.sql', 'select 1;\n'),
  }, {
    inside: () => {
      app = useApp()
      return null
    },
  })
  await openPeek('/private/tmp/scratch/query.sql')
  await waitFor(() => expect(peekText()).toBe('select 1;\n'))
  const reads = peekReads(fake.calls, '/private/tmp/scratch/query.sql')

  app.peeks.open('w2', { path: '/tmp/plan.md' })
  app.peeks.close('w2')
  await settle()
  expect(peekReads(fake.calls, '/private/tmp/scratch/query.sql')).toBe(reads)
})

test('Back and Forward step through the files the peek showed, and opening a file drops the ones ahead', async () => {
  mount({
    [peekPath('/tmp/plan.md')]: file('/tmp/plan.md', '# Plan\n'),
    [peekPath('/code/alpha/src/a.ts')]: file('/code/alpha/src/a.ts', 'export {}\n', 'w1'),
  })
  const button = (title: string) => peek().getByTitle(title) as HTMLButtonElement
  await openPeek('/private/tmp/scratch/query.sql')
  expect([button('Back').disabled, button('Forward').disabled]).toEqual([true, true])
  await openPeek('/tmp/plan.md')
  expect([button('Back').disabled, button('Forward').disabled]).toEqual([false, true])

  fireEvent.click(button('Back'))
  await waitFor(() => expect(peekText()).toBe('select 1;\n'))
  expect([button('Back').disabled, button('Forward').disabled]).toEqual([true, false])
  fireEvent.click(button('Forward'))
  await waitFor(() => expect(peekText()).toBe('# Plan\n'))

  fireEvent.click(button('Back'))
  await waitFor(() => expect(peekText()).toBe('select 1;\n'))
  await openPeek('/code/alpha/src/a.ts')
  expect([button('Back').disabled, button('Forward').disabled]).toEqual([false, true])
  fireEvent.click(button('Back'))
  await waitFor(() => expect(peekText()).toBe('select 1;\n'))
})

test('Reveal in Finder shows the real file through the opener', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  mount({ [peekPath('/tmp/plan.md')]: { ...file('/tmp/plan.md', '# Plan\n'), realPath: '/private/tmp/plan.md' } })
  await openPeek('/tmp/plan.md')
  await waitFor(() => expect((peek().getByTitle('Reveal in Finder') as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(peek().getByTitle('Reveal in Finder'))
  expect(opener.revealItemInDir).toHaveBeenCalledWith('/private/tmp/plan.md')
})

test('dragging the edge resizes the peek, and the width is kept on this device', async () => {
  localStorage.setItem('gouda.peek.width', '400')
  mount()
  await openPeek('/private/tmp/scratch/query.sql')
  const handle = () => peek().getByRole('separator', { name: 'Resize file peek' })
  expect(peekPanel().style.flexBasis).toBe('400px')

  fireEvent.mouseDown(handle(), { clientX: 600 })
  fireEvent.mouseMove(window, { clientX: 500 })
  expect(peekPanel().style.flexBasis).toBe('500px')
  fireEvent.mouseUp(window, { clientX: 450 })
  expect(peekPanel().style.flexBasis).toBe('550px')
  expect(localStorage.getItem('gouda.peek.width')).toBe('550')

  fireEvent.mouseDown(handle(), { clientX: 450 })
  fireEvent.mouseUp(window, { clientX: 2000 })
  expect(peekPanel().style.flexBasis).toBe('280px')
  fireEvent.keyDown(handle(), { key: 'ArrowLeft' })
  expect(peekPanel().style.flexBasis).toBe('296px')

  cleanup()
  mount()
  await openPeek('/private/tmp/scratch/query.sql')
  expect(peekPanel().style.flexBasis).toBe('296px')
})

test('the peek stays open across sessions in the worktree and closes when you switch worktree', async () => {
  const other = { ...worktree, id: 'w2', name: 'other', branch: 'other', path: '/code/alpha.worktrees/other', isPrimary: false }
  mount({
    '/v1/worktrees': [worktree, other],
    '/v1/sessions': [session, { ...session, id: 's2', title: 'Second', order: -1 }],
    '/v1/sessions/s2/events': [],
    '/v1/sessions/s2/commands': [],
  })
  await openPeek('/private/tmp/scratch/query.sql')
  fireEvent.click(screen.getByRole('tab', { name: /Second/ }))
  await waitFor(() => expect(screen.getByRole('tab', { name: /Second/ }).getAttribute('aria-selected')).toBe('true'))
  await waitFor(() => expect(peekText()).toBe('select 1;\n'))

  const row = (name: string) => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === name)!
  fireEvent.click(row('other'))
  await waitFor(() => expect(screen.getByText('Claude starts when you send.')).toBeTruthy())
  fireEvent.click(row('checkout'))
  await waitFor(() => expect(screen.getByRole('tab', { name: /Second/ })).toBeTruthy())
  expect(screen.queryByRole('complementary', { name: 'File peek' })).toBeNull()
})
