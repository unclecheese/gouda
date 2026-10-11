import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import type { ChangedFile, CommitDetail, Stash } from '@gouda/plugin-changes/contract/changes.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { ApiError } from '@gouda/ui/errors.ts'
import { fakeApi } from './fake-api.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'
const clean: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0 }
const conflicts: GitStatus = { ...clean, dirty: true, modified: 1, conflicted: 1 }
const conflictedFile: ChangedFile = { path: 'src/a.txt', staged: null, unstaged: 'conflicted', additions: 0, deletions: 0 }

const sha = 'a'.repeat(40)
const stash: Stash = { sha, index: 0, branch: 'feature', message: 'Stash 1', at: Date.now() }
const detail: CommitDetail = { sha, parents: ['b'.repeat(40)], author: 'Ada', email: 'ada@example.com', at: Date.now(), message: 'On feature: Stash 1', files: [] }

function setup(git: GitStatus, files: ChangedFile[] = [], routes: Record<string, unknown> = {}) {
  const fake = fakeApi({ [base]: { files }, [`${base}/stashes`]: [stash], [`${base}/stashes/${sha}`]: detail, ...routes })
  const [status, setStatus] = createSignal(git)
  const edits: string[] = []
  render(() => (
    <ChangesView api={fake.api} worktreeId="w1" projectId="p1" git={status()} defaultBranch="main" onError={(e) => { throw e }} onOpenInEditor={(path) => edits.push(path)} />
  ))
  return { ...fake, setStatus, edits }
}

const posts = (calls: Array<{ method: string; path: string; body?: unknown }>, route: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === `${base}/${route}`).map((c) => c.body)

test('files conflicted with no operation show a banner to resolve them, without Continue or Abort, and Discard all stays', async () => {
  const { edits } = setup(conflicts, [conflictedFile])
  const banner = await screen.findByRole('region', { name: 'Conflicts' })
  expect(within(banner).getByText('Resolve them, then mark them resolved')).toBeTruthy()
  expect(within(banner).queryByRole('button', { name: 'Continue' })).toBeNull()
  expect(within(banner).queryByRole('button', { name: 'Abort' })).toBeNull()
  expect(within(banner).queryByText(/stash is kept/)).toBeNull()
  expect(screen.getByRole('button', { name: 'Discard all' })).toBeTruthy()

  fireEvent.click(within(banner).getByTitle('Open src/a.txt in the editor'))
  expect(edits).toEqual(['src/a.txt'])
})

test('no banner shows while nothing is conflicted and no operation is in progress', async () => {
  setup({ ...clean, dirty: true, modified: 1 }, [{ path: 'b.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 0 }])
  await screen.findByText('b.txt')
  expect(screen.queryByRole('region', { name: 'Conflicts' })).toBeNull()
})

test('after a pop that conflicts, the banner says the stash is kept until the files are resolved', async () => {
  const { setStatus } = setup(clean, [], { [`POST ${base}/stashes/${sha}/pop`]: { status: conflicts, conflicted: true } })
  fireEvent.click(await screen.findByRole('tab', { name: 'Stashes' }))
  fireEvent.click(await screen.findByText('Stash 1', { selector: '.history-subject' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Pop' }))
  await screen.findByText('Applied with conflicts. The stash is kept; drop it once resolved.')
  setStatus(conflicts)

  const banner = await screen.findByRole('region', { name: 'Conflicts' })
  expect(within(banner).getByText('The stash is kept; drop it once resolved.')).toBeTruthy()

  setStatus(clean)
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Conflicts' })).toBeNull())
  setStatus(conflicts)
  const later = await screen.findByRole('region', { name: 'Conflicts' })
  expect(within(later).queryByText(/stash is kept/)).toBeNull()
})

test('an apply that conflicts doesn’t say to drop the stash', async () => {
  const { setStatus } = setup(clean, [], { [`POST ${base}/stashes/${sha}/apply`]: { status: conflicts, conflicted: true } })
  fireEvent.click(await screen.findByRole('tab', { name: 'Stashes' }))
  fireEvent.click(await screen.findByText('Stash 1', { selector: '.history-subject' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Apply' }))
  await screen.findByText(/Applied with conflicts/)
  setStatus(conflicts)

  const banner = await screen.findByRole('region', { name: 'Conflicts' })
  expect(within(banner).queryByText(/stash is kept/)).toBeNull()
})

test('a cherry-pick in progress reads as one, and Skip after an empty commit skips the pick', async () => {
  const message = 'Resolving the conflict left this commit with no changes. Skip it to carry on with the rest.'
  const { calls } = setup({ ...clean, operation: 'cherry-pick' }, [], {
    [`POST ${base}/continue`]: new ApiError(409, 'rebase_empty', message),
    [`POST ${base}/skip`]: { status: clean },
  })
  const banner = await screen.findByRole('region', { name: 'Cherry-pick in progress' })
  expect(within(banner).getByRole('button', { name: 'Abort' }).title).toBe('git cherry-pick --abort')
  fireEvent.click(within(banner).getByRole('button', { name: 'Continue' }))
  await screen.findByRole('alert')

  const skip = within(banner).getByRole('button', { name: 'Skip' })
  expect(skip.title).toBe('git cherry-pick --skip')
  fireEvent.click(skip)
  await waitFor(() => expect(posts(calls, 'skip')).toHaveLength(1))
})

test('a revert in progress reads as one, with Continue and Abort', async () => {
  setup({ ...conflicts, operation: 'revert' }, [conflictedFile])
  const banner = await screen.findByRole('region', { name: 'Revert in progress' })
  expect(within(banner).getByText('1 conflicted')).toBeTruthy()
  expect(within(banner).getByRole('button', { name: 'Continue' })).toBeTruthy()
  expect(within(banner).getByRole('button', { name: 'Abort' }).title).toBe('git revert --abort')
  expect(screen.queryByRole('button', { name: 'Discard all' })).toBeNull()
})
