import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { GitStatus, Session } from '@gouda/protocol/domain.ts'
import type { Conflicts } from '@gouda/plugin-changes/contract/changes.ts'
import { markedLines } from '@gouda/plugin-editor/client/line-markers.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { list, listing, mountShell, openFile, openTool, read, row, writes } from './editor-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

const conflicted =
  'top\n<<<<<<< HEAD\nours one\n||||||| parent of 9bf09c2 (feat)\nbase one\n=======\ntheirs one\n>>>>>>> 9bf09c2 (feat)\nmiddle\n<<<<<<< HEAD\nours two\n=======\ntheirs two\n>>>>>>> 9bf09c2 (feat)\nend\n'

const status: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: true, modified: 1, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: 'rebase', conflicted: 1 }
const conflicts: Conflicts = {
  operation: 'rebase',
  sides: { ours: { label: 'origin/main' }, theirs: { label: 'Your commit 9bf09c2 feat' } },
  files: [{ path: 'src/a.txt', kind: 'both-modified', binary: false, markers: 2, line: 2 }],
  stash: null,
}

const session: Session = { id: 's1', worktreeId: 'w1', title: 'Session s1', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }

function mount(routes: Record<string, unknown> = {}) {
  return mountShell({
    '/v1/git/status': { w1: status },
    '/v1/worktrees/w1/changes/conflicts': conflicts,
    [list('')]: listing(['src', true]),
    [list('src')]: listing(['a.txt'], ['b.txt']),
    [read('src/a.txt')]: { text: conflicted },
    [read('src/b.txt')]: { text: conflicted },
    ...routes,
  })
}

async function openConflicted(routes: Record<string, unknown> = {}) {
  const fake = mount(routes)
  await openTool('Editor')
  fireEvent.click(await waitFor(() => row('src')))
  await openFile('src/a.txt')
  await screen.findByRole('toolbar', { name: 'Merge conflict' })
  return fake
}

const bar = () => within(screen.getByRole('toolbar', { name: 'Merge conflict' }))
const block = (n: number) => within(screen.getByRole('group', { name: `Conflict ${n}` }))
const stages = (calls: Array<{ method: string; path: string; body?: unknown }>) =>
  calls.filter((c) => c.method === 'POST' && c.path === '/v1/worktrees/w1/changes/stage').map((c) => c.body)

test('each conflict block offers Keep for each side, named by the conflicts route, and Keep both', async () => {
  await openConflicted()
  for (const n of [1, 2]) {
    await waitFor(() => expect(block(n).getByRole('button', { name: 'Keep origin/main' })).toBeTruthy())
    expect(block(n).getByRole('button', { name: 'Keep Your commit 9bf09c2 feat' })).toBeTruthy()
    expect(block(n).getByRole('button', { name: 'Keep both' })).toBeTruthy()
  }
  expect(document.querySelectorAll('.cm-conflict-ours').length).toBeGreaterThan(0)
  expect(document.querySelectorAll('.cm-conflict-base').length).toBeGreaterThan(0)
  expect(document.querySelectorAll('.cm-conflict-theirs').length).toBeGreaterThan(0)
})

test('Keep both rewrites its block as one undoable edit, which autosaves like typing', async () => {
  const fake = await openConflicted()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  fireEvent.click(await waitFor(() => block(1).getByRole('button', { name: 'Keep both' })))
  const kept = 'top\nours one\ntheirs one\nmiddle\n<<<<<<< HEAD\nours two\n=======\ntheirs two\n>>>>>>> 9bf09c2 (feat)\nend\n'
  expect(codeEditor().text()).toBe(kept)
  await vi.advanceTimersByTimeAsync(1500)
  expect(writes(fake.calls).map((c) => c.body)).toEqual([{ path: 'src/a.txt', content: kept }])
  vi.useRealTimers()

  codeEditor().press('z')
  expect(codeEditor().text()).toBe(conflicted)
})

test('the head counts what is left, keeps one side throughout, and Mark resolved turns primary at zero and stages the saved file', async () => {
  const fake = await openConflicted()
  await waitFor(() => expect(bar().getByText('Merge conflict · 2 left')).toBeTruthy())
  const mark = bar().getByRole('button', { name: 'Mark resolved' })
  expect(mark.getAttribute('data-variant')).toBe('outline')

  fireEvent.click(await waitFor(() => block(2).getByRole('button', { name: 'Keep Your commit 9bf09c2 feat' })))
  await waitFor(() => expect(bar().getByText('Merge conflict · 1 left')).toBeTruthy())
  fireEvent.click(bar().getByRole('button', { name: 'Keep all origin/main' }))
  expect(codeEditor().text()).toBe('top\nours one\nmiddle\ntheirs two\nend\n')
  await waitFor(() => expect(bar().getByText('Merge conflict · 0 left')).toBeTruthy())
  expect(mark.getAttribute('data-variant')).toBe('filled')

  fireEvent.click(mark)
  await waitFor(() => expect(stages(fake.calls)).toEqual([{ paths: ['src/a.txt'] }]))
  const put = fake.calls.findIndex((c) => c.method === 'PUT')
  expect(put).toBeGreaterThan(-1)
  expect(put).toBeLessThan(fake.calls.findIndex((c) => c.method === 'POST' && c.path.endsWith('/stage')))
  expect(await screen.findByText('Marked src/a.txt resolved.')).toBeTruthy()
})

test('Mark resolved with markers left says how many and offers Mark resolved anyway', async () => {
  const message = 'src/a.txt still has 2 conflict markers.'
  const fake = await openConflicted({
    'POST /v1/worktrees/w1/changes/stage': (body: { force?: boolean }) => {
      if (!body.force) throw new ApiError(409, 'conflict_markers', message)
    },
  })
  fireEvent.click(bar().getByRole('button', { name: 'Mark resolved' }))
  expect(await screen.findByText(message)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Mark resolved anyway' }))
  await waitFor(() => expect(stages(fake.calls)).toEqual([{ paths: ['src/a.txt'] }, { paths: ['src/a.txt'], force: true }]))
  await waitFor(() => expect(screen.queryByText(message)).toBeNull())
})

test('conflict blocks are marked in the gutter as the text changes', async () => {
  await openConflicted()
  const conflictLines = () => markedLines(codeEditor().view.state).filter(({ kinds }) => kinds.includes('conflict')).map(({ line }) => line)
  await waitFor(() => expect(conflictLines()).toEqual([2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14]))
  expect(document.querySelector('.cm-line-marker-bar[data-kind="conflict"]')).toBeTruthy()
  fireEvent.click(block(1).getByRole('button', { name: 'Keep origin/main' }))
  expect(conflictLines()).toEqual([4, 5, 6, 7, 8])
})

test('next and previous move between blocks, from the head and with F7', async () => {
  await openConflicted()
  const line = () => codeEditor().view.state.doc.lineAt(codeEditor().selection().head).number
  await waitFor(() => expect(bar().getByText('Merge conflict · 2 left')).toBeTruthy())
  fireEvent.click(bar().getByTitle('Next conflict (F7)'))
  expect(line()).toBe(2)
  codeEditor().view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'F7', bubbles: true, cancelable: true }))
  expect(line()).toBe(10)
  fireEvent.click(bar().getByTitle('Previous conflict (⇧F7)'))
  expect(line()).toBe(2)
})

test('Ask Claude to resolve puts the request, naming both sides, in the session draft without sending it', async () => {
  const fake = await openConflicted({ '/v1/sessions': [session], '/v1/sessions/s1/events': [], '/v1/sessions/s1/commands': [] })
  fireEvent.click(bar().getByRole('button', { name: 'Ask Claude to resolve' }))
  const prompt = await waitFor(() => screen.getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement)
  await waitFor(() => expect(prompt.value).toBe('Resolve the merge conflicts in src/a.txt (ours: origin/main, theirs: Your commit 9bf09c2 feat) '))
  expect(fake.calls.some((c) => c.method === 'POST' && c.path.startsWith('/v1/sessions/s1/'))).toBe(false)
})

test('a file that isn’t conflicted has no conflict head or actions, even with markers in it', async () => {
  mount()
  await openTool('Editor')
  fireEvent.click(await waitFor(() => row('src')))
  await openFile('src/b.txt')
  expect(screen.queryByRole('toolbar', { name: 'Merge conflict' })).toBeNull()
  expect(screen.queryByRole('group', { name: 'Conflict 1' })).toBeNull()
  expect(markedLines(codeEditor().view.state).some(({ kinds }) => kinds.includes('conflict'))).toBe(false)
})
