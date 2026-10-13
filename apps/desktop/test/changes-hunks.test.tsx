import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test } from 'vitest'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { ApiError } from '@gouda/ui/errors.ts'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'

// Rows: 0 hunk, 1 context, 2 -two, 3 +2, 4 hunk, 5 context, 6 -nine, 7 +9, 8 +9½.
const diff = '@@ -1,2 +1,2 @@\n one\n-two\n+2\n@@ -8,2 +8,3 @@\n eight\n-nine\n+9\n+9½\n'

function setup(files: unknown[], routes: Record<string, unknown> = {}) {
  const fake = fakeApi({ ...unchangedBranch(base), [base]: { files }, ...routes })
  render(() => <ChangesView api={fake.api} worktreeId="w1" projectId="p1" defaultBranch="main" onError={(e) => { throw e }} />)
  showUnstaged()
  return fake
}

const modified = { path: 'a.txt', staged: null, unstaged: 'modified', additions: 3, deletions: 2 }
const linesPosts = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'POST' && c.path === `${base}/lines`)

test('a hunk’s Stage posts its added and removed rows with the diff’s digest', async () => {
  const { calls } = setup([modified], { [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: true } })
  fireEvent.click(await screen.findByText('a.txt'))

  const stage = await screen.findAllByRole('button', { name: 'Stage hunk' })
  expect(stage).toHaveLength(2)
  fireEvent.click(stage[1]!)

  await waitFor(() => expect(linesPosts(calls)).toEqual([
    { method: 'POST', path: `${base}/lines`, body: { path: 'a.txt', side: 'unstaged', action: 'stage', digest: 'd1', lines: [6, 7, 8] } },
  ]))
})

test('a staged hunk offers Unstage and no Discard, and a staged rename sends its old path', async () => {
  const { calls } = setup([{ path: 'b.txt', from: 'old.txt', staged: 'renamed', unstaged: null, additions: 1, deletions: 1 }], {
    [`${base}/diff?path=b.txt&staged=1&from=old.txt`]: { diff, digest: 'd2', lineControls: true },
  })
  fireEvent.click(await screen.findByText('b.txt'))

  fireEvent.click((await screen.findAllByRole('button', { name: 'Unstage hunk' }))[0]!)

  expect(screen.queryByRole('button', { name: 'Discard hunk' })).toBeNull()
  await waitFor(() => expect(linesPosts(calls).map((c) => c.body)).toEqual([
    { path: 'b.txt', from: 'old.txt', side: 'staged', action: 'unstage', digest: 'd2', lines: [2, 3] },
  ]))
})

test('a working-tree hunk’s Discard asks to be pressed again', async () => {
  const { calls } = setup([modified], { [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: true } })
  fireEvent.click(await screen.findByText('a.txt'))

  fireEvent.click((await screen.findAllByRole('button', { name: 'Discard hunk' }))[0]!)
  expect(linesPosts(calls)).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Discard hunk?' }))

  await waitFor(() => expect(linesPosts(calls).map((c) => c.body)).toEqual([
    { path: 'a.txt', side: 'unstaged', action: 'discard', digest: 'd1', lines: [2, 3] },
  ]))
})

test('a diff that changed underneath reloads, saying why', async () => {
  const { calls } = setup([modified], {
    [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: true },
    [`POST ${base}/lines`]: new ApiError(409, 'diff_stale', 'This file changed since its diff was shown.'),
  })
  fireEvent.click(await screen.findByText('a.txt'))
  const before = calls.filter((c) => c.path === `${base}/diff?path=a.txt`).length

  fireEvent.click((await screen.findAllByRole('button', { name: 'Stage hunk' }))[0]!)

  expect(await screen.findByText('This file changed since its diff was shown.')).toBeTruthy()
  await waitFor(() => expect(calls.filter((c) => c.path === `${base}/diff?path=a.txt`).length).toBeGreaterThan(before))
  expect(screen.getByText('This file changed since its diff was shown.')).toBeTruthy()
})

test('hunk controls are hidden when only the whole file can change, and an untracked file can’t discard a hunk', async () => {
  setup([modified, { path: 'new.txt', staged: null, unstaged: 'untracked', additions: 1, deletions: 0 }], {
    [`${base}/diff?path=a.txt`]: { diff, digest: 'd1', lineControls: false },
    [`${base}/diff?path=new.txt`]: { diff: '@@ -0,0 +1 @@\n+new\n', digest: 'd3', lineControls: true },
  })
  fireEvent.click(await screen.findByText('a.txt'))
  expect(await screen.findByText('+9½')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Stage hunk' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Discard hunk' })).toBeNull()

  fireEvent.click(screen.getByText('new.txt'))
  expect(await screen.findByRole('button', { name: 'Stage hunk' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Discard hunk' })).toBeNull()
})
