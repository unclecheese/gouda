import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import type { ChangesApi } from '@gouda/plugin-changes/client/api.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { ApiError } from '@gouda/ui/errors.ts'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const base = '/v1/worktrees/w1/changes'
const modified = { path: 'a.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 1 }
const head = { sha: 'abc', message: 'Last commit\n\nWith a body.' }

function setup(files: unknown[], routes: Record<string, unknown> = {}, wrap: (api: ChangesApi) => ChangesApi = (api) => api) {
  const fake = fakeApi({
    ...unchangedBranch(base),
    [base]: { files },
    [`${base}/head`]: head,
    [`POST ${base}/commit`]: { sha: 'def' },
    ...routes,
  })
  const onCommitted = vi.fn()
  const mount = () => {
    render(() => (
      <ChangesView api={wrap(fake.api)} worktreeId="w1" projectId="p1" defaultBranch="main" onError={(e) => { throw e }} onCommitted={onCommitted} />
    ))
    showUnstaged()
  }
  mount()
  return { ...fake, onCommitted, mount }
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const messageBox = async () => (await screen.findByPlaceholderText('Commit message')) as HTMLTextAreaElement
const amendToggle = () => screen.getByLabelText('Amend') as HTMLInputElement
const posts = (calls: Array<{ method: string; path: string; body?: unknown }>, route: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === `${base}/${route}`).map((c) => c.body)

test('discarding a file asks first, then posts its path', async () => {
  const { calls } = setup([modified])
  await screen.findByText('a.txt')
  fireEvent.click(button('Discard'))
  expect(posts(calls, 'discard')).toEqual([])
  fireEvent.click(button('Discard?'))
  await waitFor(() => expect(posts(calls, 'discard')).toEqual([{ paths: ['a.txt'] }]))
})

test('discarding a rename sends where it came from', async () => {
  const { calls } = setup([{ path: 'b.txt', from: 'a.txt', staged: 'renamed', unstaged: null, additions: 0, deletions: 0 }])
  await screen.findByText('b.txt')
  fireEvent.click(button('Discard'))
  fireEvent.click(button('Discard?'))
  await waitFor(() => expect(posts(calls, 'discard')).toEqual([{ paths: ['b.txt'], from: 'a.txt' }]))
})

test('discard all asks first, then discards the whole worktree', async () => {
  const { calls } = setup([modified])
  await screen.findByText('a.txt')
  fireEvent.click(button('Discard all'))
  expect(posts(calls, 'discard-all')).toEqual([])
  fireEvent.click(button('Discard all changes?'))
  await waitFor(() => expect(posts(calls, 'discard-all')).toEqual([undefined]))
})

test('a discard while Claude is working asks again, and discards anyway once confirmed', async () => {
  const busy = new ApiError(409, 'worktree_busy', 'Claude is working in this worktree.')
  const { calls } = setup([modified], {
    [`POST ${base}/discard`]: (body: { force?: boolean }) => {
      if (!body.force) throw busy
      return { status: {} }
    },
  })
  await screen.findByText('a.txt')
  fireEvent.click(button('Discard'))
  fireEvent.click(button('Discard?'))

  const prompt = await screen.findByRole('alertdialog')
  expect(prompt.textContent).toContain('Claude is working in this worktree. Discard anyway?')
  fireEvent.click(button('Discard anyway'))

  await waitFor(() => expect(posts(calls, 'discard')).toEqual([{ paths: ['a.txt'] }, { paths: ['a.txt'], force: true }]))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
})

test('amend fills an empty box with the last commit’s message, and the button amends', async () => {
  const { calls, onCommitted } = setup([{ ...modified, staged: 'modified', unstaged: null }])
  const box = await messageBox()
  fireEvent.click(amendToggle())
  await waitFor(() => expect(box.value).toBe(head.message))
  expect(screen.getByText('amend')).toBeTruthy()
  fireEvent.click(button('amend'))
  await waitFor(() => expect(onCommitted).toHaveBeenCalledWith('def'))
  expect(posts(calls, 'commit')).toEqual([{ message: head.message, all: false, amend: true }])
  await waitFor(() => expect(amendToggle().checked).toBe(false))
})

test('amend keeps what was typed, even while the last message loads', async () => {
  let answer!: (value: unknown) => void
  setup([modified], {}, (api) => ({
    ...api,
    get: <T,>(path: string) => (path === `${base}/head` ? new Promise<T>((resolve) => { answer = resolve as (value: unknown) => void }) : api.get<T>(path)),
  }))
  const box = await messageBox()
  fireEvent.click(amendToggle())
  fireEvent.input(box, { target: { value: 'Typed while loading' } })
  answer(head)
  await Promise.resolve()
  expect(box.value).toBe('Typed while loading')

  fireEvent.click(amendToggle())
  fireEvent.click(amendToggle())
  expect(box.value).toBe('Typed while loading')
})

test('amend on a clean tree rewords the last commit', async () => {
  const { calls } = setup([])
  expect(await screen.findByText('No changes')).toBeTruthy()
  const box = await messageBox()
  expect(button('commit all').disabled).toBe(true)
  fireEvent.click(amendToggle())
  await waitFor(() => expect(box.value).toBe(head.message))
  fireEvent.input(box, { target: { value: 'Reworded' } })
  fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  await waitFor(() => expect(posts(calls, 'commit')).toEqual([{ message: 'Reworded', all: false, amend: true }]))
})

test('the draft survives a remount and clears once the commit lands', async () => {
  const { mount, onCommitted } = setup([modified])
  fireEvent.input(await messageBox(), { target: { value: 'Half written' } })
  cleanup()
  mount()
  const box = await messageBox()
  expect(box.value).toBe('Half written')

  fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  await waitFor(() => expect(onCommitted).toHaveBeenCalled())
  await waitFor(() => expect(box.value).toBe(''))
  cleanup()
  mount()
  expect((await messageBox()).value).toBe('')
})

test('a hook’s refusal shows what it printed and keeps the draft', async () => {
  const refusal = new ApiError(409, 'commit_failed', 'lint failed: a.txt')
  const { onCommitted } = setup([modified], { [`POST ${base}/commit`]: refusal })
  const box = await messageBox()
  fireEvent.input(box, { target: { value: 'Blocked' } })
  fireEvent.click(button('commit all'))
  expect((await screen.findByRole('alert')).textContent).toBe('lint failed: a.txt')
  expect(box.value).toBe('Blocked')
  expect(onCommitted).not.toHaveBeenCalled()
})

test('a commit that leaves the tree clean doesn’t bring its message back', async () => {
  const fake = setup([modified])
  fake.routes[`POST ${base}/commit`] = () => {
    fake.routes[base] = { files: [] }
    fake.emit('git:status', { worktreeId: 'w1' })
    return { sha: 'def' }
  }
  const box = await messageBox()
  fireEvent.input(box, { target: { value: 'Last one' } })
  fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  expect(await screen.findByText('No changes')).toBeTruthy()
  await waitFor(() => expect(fake.onCommitted).toHaveBeenCalled())
  await waitFor(() => expect((screen.getByPlaceholderText('Commit message') as HTMLTextAreaElement).value).toBe(''))
  expect(localStorage.length).toBe(0)
})

test('Write with Claude fills an empty box with Claude’s message, to edit before committing', async () => {
  const { calls, onCommitted } = setup([modified], { [`POST ${base}/message`]: { message: 'Fix the parser\n\nIt crashed.' } })
  const box = await messageBox()
  fireEvent.click(button('Write with Claude'))
  await waitFor(() => expect(box.value).toBe('Fix the parser\n\nIt crashed.'))
  expect(posts(calls, 'message')).toEqual([undefined])
  expect(posts(calls, 'commit')).toEqual([])
  expect(onCommitted).not.toHaveBeenCalled()

  fireEvent.input(box, { target: { value: 'Fix the parser' } })
  fireEvent.click(button('commit all'))
  await waitFor(() => expect(posts(calls, 'commit')).toEqual([{ message: 'Fix the parser', all: true, amend: false }]))
})

test('what Claude spent writing the message shows beside it, until the commit', async () => {
  const usage = { inputTokens: 1200, cacheReadTokens: 0, outputTokens: 40, costUsd: 0.006, turns: 1 }
  setup([modified], { [`POST ${base}/message`]: { message: 'Fix the parser', usage } })
  const box = await messageBox()
  fireEvent.click(button('Write with Claude'))
  await waitFor(() => expect(box.value).toBe('Fix the parser'))
  expect(screen.getByText(/^\$0\.01 · 1 turn/)).toBeTruthy()

  fireEvent.click(button('commit all'))
  await waitFor(() => expect(screen.queryByText(/^\$0\.01 · 1 turn/)).toBeNull())
})

test('Write with Claude asks Replace? before overwriting what’s typed', async () => {
  const { calls } = setup([modified], { [`POST ${base}/message`]: { message: 'From Claude' } })
  const box = await messageBox()
  fireEvent.input(box, { target: { value: 'Mine' } })
  fireEvent.click(button('Write with Claude'))
  expect(posts(calls, 'message')).toEqual([])
  expect(box.value).toBe('Mine')
  fireEvent.click(button('Replace?'))
  await waitFor(() => expect(box.value).toBe('From Claude'))
})

test('typing while Claude writes wins', async () => {
  let answer!: (value: unknown) => void
  setup([modified], {}, (api) => ({
    ...api,
    post: <T,>(path: string, body?: unknown) => (path === `${base}/message` ? new Promise<T>((resolve) => { answer = resolve as (value: unknown) => void }) : api.post<T>(path, body)),
  }))
  const box = await messageBox()
  fireEvent.click(button('Write with Claude'))
  await waitFor(() => expect(button('Writing…').disabled).toBe(true))
  fireEvent.input(box, { target: { value: 'Typed meanwhile' } })
  answer({ message: 'From Claude' })
  await waitFor(() => expect(button('Write with Claude').disabled).toBe(false))
  expect(box.value).toBe('Typed meanwhile')
})

test('a Claude failure shows why and leaves the box alone', async () => {
  const failure = new ApiError(502, 'claude_failed', 'Claude took too long to answer.')
  setup([modified], { [`POST ${base}/message`]: failure })
  const box = await messageBox()
  fireEvent.click(button('Write with Claude'))
  expect((await screen.findByRole('alert')).textContent).toBe('Claude took too long to answer.')
  expect(box.value).toBe('')
})

test('Write with Claude is off on a clean tree', async () => {
  setup([])
  expect(await screen.findByText('No changes')).toBeTruthy()
  expect(button('Write with Claude').disabled).toBe(true)
})
