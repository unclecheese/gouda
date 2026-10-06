import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { fakeApi } from './fake-api.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'

function setup(files: unknown[]) {
  const fake = fakeApi({
    [base]: { files },
    [`${base}/diff?path=a.txt`]: { diff: '@@ -1 +1 @@\n-old\n+new\n' },
    [`POST ${base}/commit`]: { sha: 'abc' },
  })
  const onCommitted = vi.fn()
  render(() => <ChangesView api={fake.api} worktreeId="w1" onError={(e) => { throw e }} onCommitted={onCommitted} />)
  return { ...fake, onCommitted }
}

test('an empty worktree says there is nothing to commit', async () => {
  setup([])
  expect(await screen.findByText('No changes')).toBeTruthy()
})

test('selecting a file shows its diff, and staging posts its path', async () => {
  const { calls } = setup([{ path: 'a.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 1 }])
  fireEvent.click(await screen.findByText('a.txt'))
  expect(await screen.findByText('+new')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Stage'))
  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: `${base}/stage`, body: { paths: ['a.txt'] } }))
})

test('with nothing staged, ⌘⏎ commits everything', async () => {
  const { calls, onCommitted } = setup([{ path: 'a.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 1 }])
  const box = await screen.findByPlaceholderText('Commit message')
  expect(screen.getByText('commit all')).toBeTruthy()
  fireEvent.input(box, { target: { value: 'Ship it' } })
  fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  await waitFor(() => expect(onCommitted).toHaveBeenCalledWith('abc'))
  expect(calls).toContainEqual({ method: 'POST', path: `${base}/commit`, body: { message: 'Ship it', all: true } })
})

test('a git status event for the worktree reloads the list', async () => {
  const { calls, emit } = setup([])
  await screen.findByText('No changes')
  const before = calls.filter((c) => c.path === base).length
  emit('git:status', { worktreeId: 'other' })
  emit('git:status', { worktreeId: 'w1' })
  await waitFor(() => expect(calls.filter((c) => c.path === base).length).toBe(before + 1))
})
