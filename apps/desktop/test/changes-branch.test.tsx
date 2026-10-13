import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'

const branch = {
  base: 'origin/main',
  mergeBase: 'b0',
  files: [
    { path: 'src/app.ts', status: 'modified', additions: 3, deletions: 1, onDisk: true },
    { path: 'notes.txt', status: 'untracked', additions: 2, deletions: 0, onDisk: true },
  ],
}

function setup(routes: Record<string, unknown> = {}) {
  const fake = fakeApi({
    [base]: { files: [{ path: 'a.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 1 }] },
    [`${base}/branch`]: branch,
    [`${base}/branch/diff?path=src%2Fapp.ts`]: { diff: '@@ -1 +1,3 @@\n-old\n+new\n+more\n+again\n' },
    [`${base}/branch/diff?path=notes.txt`]: { diff: '@@ -0,0 +1,2 @@\n+jot\n+down\n' },
    ...routes,
  })
  const onOpenInEditor = vi.fn()
  render(() => <ChangesView api={fake.api} worktreeId="w1" projectId="p1" defaultBranch="main" onError={(e) => { throw e }} onOpenInEditor={onOpenInEditor} />)
  return { ...fake, onOpenInEditor }
}

const rows = () => [...document.querySelectorAll('.changes-body:not([hidden]) .changes-row .changes-name')].map((e) => e.textContent)

test('Changes opens on everything the branch changes against its base, the first file’s diff showing', async () => {
  setup()
  expect(screen.getByRole('tab', { name: 'All' }).getAttribute('aria-selected')).toBe('true')
  await screen.findByText('Against origin/main')
  expect(rows()).toEqual(['app.ts', 'notes.txt'])
  expect(document.querySelector('.changes-totals')!.textContent).toBe('+5 −1')
  await screen.findByText('+again')

  fireEvent.click(screen.getByText('notes.txt'))
  await screen.findByText('+down')
})

test('Unstaged shows the uncommitted changes, and All goes back', async () => {
  setup()
  await screen.findByText('Against origin/main')
  fireEvent.click(screen.getByRole('tab', { name: 'Unstaged' }))
  await waitFor(() => expect(rows()).toEqual(['a.txt']))
  fireEvent.click(screen.getByRole('tab', { name: 'All' }))
  await waitFor(() => expect(rows()).toEqual(['app.ts', 'notes.txt']))
})

test('a branch matching its base, or a repo without one, says so', async () => {
  setup({ [`${base}/branch`]: { base: 'origin/main', mergeBase: 'b0', files: [] } })
  expect(await screen.findByText('This branch matches origin/main.')).toBeTruthy()
  cleanup()
  setup({ [`${base}/branch`]: { base: null, mergeBase: null, files: [] } })
  expect(await screen.findByText('No base branch')).toBeTruthy()
})

test('the branch’s changes read again when the worktree’s status changes', async () => {
  const fake = setup()
  await screen.findByText('Against origin/main')
  fake.routes[`${base}/branch`] = { ...branch, files: [...branch.files, { path: 'z.txt', status: 'added', additions: 1, deletions: 0, onDisk: true }] }
  fake.emit('git:status', { worktreeId: 'w1' })
  await waitFor(() => expect(rows()).toEqual(['app.ts', 'notes.txt', 'z.txt']))
})

test('Open in editor opens the worktree’s own file at its first change', async () => {
  const { onOpenInEditor } = setup()
  await screen.findByText('+again')
  fireEvent.click(screen.getByTitle('Open in editor'))
  expect(onOpenInEditor).toHaveBeenCalledWith('src/app.ts', 1)
})
