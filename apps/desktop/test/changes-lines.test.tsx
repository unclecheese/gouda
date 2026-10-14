import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test } from 'vitest'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'

// Rows: 0 hunk, 1 context, 2 -two, 3 +2, 4 hunk, 5 context, 6 -nine, 7 +9, 8 +9½.
const diff = '@@ -1,2 +1,2 @@\n one\n-two\n+2\n@@ -8,2 +8,3 @@\n eight\n-nine\n+9\n+9½\n'

const modified = { path: 'a.txt', staged: null, unstaged: 'modified', additions: 3, deletions: 2 }

function setup(files: unknown[], routes: Record<string, unknown> = {}) {
  const fake = fakeApi({ ...unchangedBranch(base), [base]: { files }, ...routes })
  render(() => <ChangesView api={fake.api} worktreeId="w1" projectId="p1" defaultBranch="main" onError={(e) => { throw e }} />)
  showUnstaged()
  return fake
}

const linesPosts = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'POST' && c.path === `${base}/lines`).map((c) => c.body)
const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement

test('ticked lines stage together, the header counting them', async () => {
  const { calls } = setup([modified], { [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: true } })
  fireEvent.click(await screen.findByText('a.txt'))
  await screen.findByText('+9½')
  expect(screen.queryByRole('button', { name: /lines?$/ })).toBeNull()

  fireEvent.click(box('Select added line 10'))
  fireEvent.click(box('Select removed line 2'))
  expect(box('Select added line 10').checked).toBe(true)

  fireEvent.click(screen.getByRole('button', { name: 'Stage 2 lines' }))

  await waitFor(() => expect(linesPosts(calls)).toEqual([{ path: 'a.txt', side: 'unstaged', action: 'stage', digest: 'd1', lines: [2, 8] }]))
})

test('shift-click ticks every added and removed line between it and the last click', async () => {
  const { calls } = setup([modified], { [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: true } })
  fireEvent.click(await screen.findByText('a.txt'))
  await screen.findByText('+9½')

  fireEvent.click(box('Select added line 2'))
  fireEvent.click(box('Select added line 9'), { shiftKey: true })

  expect(box('Select removed line 9').checked).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Stage 3 lines' }))
  await waitFor(() => expect(linesPosts(calls)).toEqual([{ path: 'a.txt', side: 'unstaged', action: 'stage', digest: 'd1', lines: [3, 6, 7] }]))
})

test('working-tree lines discard after a second press, and staged lines offer Unstage only', async () => {
  const { calls } = setup([{ ...modified, staged: 'modified' }], {
    [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: true },
    [`${base}/diff?path=a.txt&staged=1`]: { diff, digest: 'd2', lineControls: true },
  })
  const [, unstaged] = await screen.findAllByText('a.txt')
  fireEvent.click(unstaged!)
  await screen.findByText('+9½')
  fireEvent.click(box('Select added line 2'))

  fireEvent.click(screen.getByRole('button', { name: 'Discard 1 line' }))
  expect(linesPosts(calls)).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Discard 1 line?' }))
  await waitFor(() => expect(linesPosts(calls)).toEqual([{ path: 'a.txt', side: 'unstaged', action: 'discard', digest: 'd1', lines: [3] }]))

  fireEvent.click(screen.getAllByText('a.txt')[0]!)
  await waitFor(() => expect(calls.some((c) => c.path === `${base}/diff?path=a.txt&staged=1`)).toBe(true))
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Select removed line 9' }))
  expect(screen.queryByRole('button', { name: /^Discard \d+ lines?/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Unstage 1 line' }))
  await waitFor(() => expect(linesPosts(calls).at(-1)).toEqual({ path: 'a.txt', side: 'staged', action: 'unstage', digest: 'd2', lines: [6] }))
})

test('the selection clears whenever the diff reloads', async () => {
  const { calls, emit } = setup([modified], { [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: true } })
  fireEvent.click(await screen.findByText('a.txt'))
  await screen.findByText('+9½')
  fireEvent.click(box('Select added line 2'))
  expect(screen.getByRole('button', { name: 'Stage 1 line' })).toBeTruthy()
  const before = calls.filter((c) => c.path === `${base}/diff?path=a.txt`).length

  emit('git:status', { worktreeId: 'w1' })

  await waitFor(() => expect(calls.filter((c) => c.path === `${base}/diff?path=a.txt`).length).toBeGreaterThan(before))
  await waitFor(() => expect(box('Select added line 2').checked).toBe(false))
  expect(screen.queryByRole('button', { name: 'Stage 1 line' })).toBeNull()
})

test('lines have no checkboxes when only the whole file can change', async () => {
  setup([modified], { [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: false } })
  fireEvent.click(await screen.findByText('a.txt'))
  await screen.findByText('+9½')

  expect(document.querySelectorAll('.diff-body input[type=checkbox]')).toHaveLength(0)
})
