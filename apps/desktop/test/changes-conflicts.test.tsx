import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import type { ChangedFile, CommitDetail, ConflictFile, Conflicts, Stash } from '@gouda/plugin-changes/contract/changes.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { ApiError } from '@gouda/ui/errors.ts'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'
const clean: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0 }
const conflicts: GitStatus = { ...clean, dirty: true, modified: 1, conflicted: 1 }
const conflictedFile: ChangedFile = { path: 'src/a.txt', staged: null, unstaged: 'conflicted', additions: 0, deletions: 0 }

const sha = 'a'.repeat(40)
const stash: Stash = { sha, index: 0, branch: 'feature', message: 'Stash 1', at: Date.now() }
const detail: CommitDetail = { sha, parents: ['b'.repeat(40)], author: 'Ada', email: 'ada@example.com', at: Date.now(), message: 'On feature: Stash 1', files: [] }
const stashConflicts: Conflicts = {
  operation: null,
  sides: { ours: { label: 'feature' }, theirs: { label: 'Stashed changes' } },
  files: [{ path: 'src/a.txt', kind: 'both-modified', binary: false, markers: 1, line: 1 }],
  stash: null,
}

function setup(git: GitStatus, files: ChangedFile[] = [], routes: Record<string, unknown> = {}) {
  const fake = fakeApi({ ...unchangedBranch(base), [base]: { files }, [`${base}/conflicts`]: stashConflicts, [`${base}/stashes`]: [stash], [`${base}/stashes/${sha}`]: detail, ...routes })
  const [status, setStatus] = createSignal(git)
  const edits: string[] = []
  const lines: Array<number | undefined> = []
  render(() => (
    <ChangesView
      api={fake.api}
      worktreeId="w1"
      projectId="p1"
      git={status()}
      defaultBranch="main"
      onError={(e) => { throw e }}
      onOpenInEditor={(path, line) => {
        edits.push(path)
        lines.push(line)
      }}
    />
  ))
  showUnstaged()
  return { ...fake, setStatus, edits, lines }
}

const posts = (calls: Array<{ method: string; path: string; body?: unknown }>, route: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === `${base}/${route}`).map((c) => c.body)

const rebasing: Conflicts = {
  operation: 'rebase',
  sides: { ours: { label: 'origin/main', sha: 'c'.repeat(40) }, theirs: { label: 'Your commit 9bf09c2 feat', sha: '9bf09c2'.padEnd(40, '0') } },
  files: [{ path: 'src/a.txt', kind: 'both-modified', binary: false, markers: 2, line: 4 }],
  stash: null,
}

const conflictsStatus: GitStatus = { ...conflicts, operation: 'rebase' }

/** Opens the conflict card for src/a.txt, conflicted as `file` says, mid-rebase. */
async function openCard(file: Partial<ConflictFile> = {}, routes: Record<string, unknown> = {}) {
  const given: Conflicts = { ...rebasing, files: [{ ...rebasing.files[0]!, ...file }] }
  const fake = setup(conflictsStatus, [conflictedFile], { [`${base}/conflicts`]: given, ...routes })
  fireEvent.click(await screen.findByText('a.txt', { selector: '.changes-row .changes-name' }))
  return { ...fake, card: await screen.findByRole('group', { name: 'Conflict in src/a.txt' }) }
}

test('a conflicted row shows a conflict card in place of the combined diff, and Resolve in editor opens its first marker', async () => {
  const { card, calls, edits, lines } = await openCard()
  expect(within(card).getByText('Both sides changed this file.')).toBeTruthy()
  expect(within(card).getByText('origin/main')).toBeTruthy()
  expect(within(card).getByText('Your commit 9bf09c2 feat')).toBeTruthy()
  expect(within(card).getByText('2 conflicts left')).toBeTruthy()
  expect(calls.some((c) => c.path.startsWith(`${base}/diff`))).toBe(false)

  fireEvent.click(within(card).getByRole('button', { name: 'Resolve in editor' }))
  expect(edits).toEqual(['src/a.txt'])
  expect(lines).toEqual([4])
})

test('Keep posts take with the side each button names', async () => {
  const { card, calls } = await openCard({}, { [`POST ${base}/conflicts/take`]: { status: conflictsStatus } })
  fireEvent.click(within(card).getByRole('button', { name: 'Keep origin/main' }))
  await waitFor(() => expect(posts(calls, 'conflicts/take')).toEqual([{ path: 'src/a.txt', side: 'ours' }]))
  fireEvent.click(await screen.findByRole('button', { name: 'Keep Your commit 9bf09c2 feat' }))
  await waitFor(() => expect(posts(calls, 'conflicts/take')).toHaveLength(2))
  expect(posts(calls, 'conflicts/take')[1]).toEqual({ path: 'src/a.txt', side: 'theirs' })
})

test('Reset conflict… asks first, then restarts the file', async () => {
  const { card, calls } = await openCard({}, { [`POST ${base}/conflicts/restart`]: { status: conflictsStatus } })
  const reset = within(card).getByRole('button', { name: 'Reset conflict…' })
  fireEvent.click(reset)
  expect(posts(calls, 'conflicts/restart')).toEqual([])
  fireEvent.click(reset)
  await waitFor(() => expect(posts(calls, 'conflicts/restart')).toEqual([{ path: 'src/a.txt' }]))
})

test('a binary or delete/modify conflict only offers keeping a side', async () => {
  const binary = await openCard({ binary: true, markers: 0, line: null })
  expect(within(binary.card).getByText('Binary file: keep one side.')).toBeTruthy()
  expect(within(binary.card).queryByRole('button', { name: 'Resolve in editor' })).toBeNull()
  expect(within(binary.card).queryByRole('button', { name: 'Reset conflict…' })).toBeNull()
  expect(within(binary.card).getByRole('button', { name: 'Keep origin/main' })).toBeTruthy()
  cleanup()

  const deleted = await openCard({ kind: 'deleted-by-us', markers: 0, line: null })
  expect(within(deleted.card).getByText('origin/main deleted this file, and Your commit 9bf09c2 feat changed it.')).toBeTruthy()
  expect(within(deleted.card).queryByRole('button', { name: 'Resolve in editor' })).toBeNull()
})

test('Mark resolved shows the marker refusal, and Mark resolved anyway stages the file', async () => {
  const message = 'src/a.txt still has 2 conflicts.'
  const { calls } = await openCard({}, {
    [`POST ${base}/stage`]: (body: { force?: boolean }) => {
      if (!body.force) throw new ApiError(409, 'conflict_markers', message)
    },
  })
  fireEvent.click(screen.getByTitle('Mark resolved'))
  const ask = await screen.findByRole('alertdialog', { name: 'Mark resolved anyway?' })
  expect(within(ask).getByText(`${message} Mark resolved anyway?`)).toBeTruthy()

  fireEvent.click(within(ask).getByRole('button', { name: 'Mark resolved anyway' }))
  await waitFor(() => expect(posts(calls, 'stage')).toEqual([{ paths: ['src/a.txt'] }, { paths: ['src/a.txt'], force: true }]))
  await waitFor(() => expect(screen.queryByRole('alertdialog', { name: 'Mark resolved anyway?' })).toBeNull())
})

test('the banner opens a conflicted file at its first marker', async () => {
  const { edits, lines } = setup(conflictsStatus, [conflictedFile], { [`${base}/conflicts`]: rebasing })
  const banner = await screen.findByRole('region', { name: 'Rebase in progress' })
  await waitFor(() => {
    fireEvent.click(within(banner).getByTitle('Open src/a.txt in the editor'))
    expect(lines.at(-1)).toBe(4)
  })
  expect(edits.at(-1)).toBe('src/a.txt')
})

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
  const { routes, emit, setStatus } = setup(clean, [], { [`POST ${base}/stashes/${sha}/pop`]: { status: conflicts, conflicted: true } })
  fireEvent.click(await screen.findByRole('tab', { name: 'Stashes' }))
  fireEvent.click(await screen.findByText('Stash 1', { selector: '.history-subject' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Pop' }))
  await screen.findByText('Applied with conflicts. The stash is kept; drop it once resolved.')
  routes[base] = { files: [conflictedFile] }
  routes[`${base}/conflicts`] = { ...stashConflicts, stash: sha }
  setStatus(conflicts)
  emit('git:status', { worktreeId: 'w1' })

  const banner = await screen.findByRole('region', { name: 'Conflicts' })
  expect(await within(banner).findByText('The stash is kept; drop it once resolved.')).toBeTruthy()

  routes[`${base}/conflicts`] = stashConflicts
  emit('git:status', { worktreeId: 'w1' })
  await waitFor(() => expect(within(banner).queryByText(/stash is kept/)).toBeNull())
})

test('a stash popped from a terminal that conflicts says the stash is kept, and the note survives a remount', async () => {
  const routes = { [base]: { files: [conflictedFile] }, [`${base}/conflicts`]: { ...stashConflicts, stash: sha } }
  setup(conflicts, [], routes)
  expect(await within(await screen.findByRole('region', { name: 'Conflicts' })).findByText('The stash is kept; drop it once resolved.')).toBeTruthy()

  cleanup()
  setup(conflicts, [], routes)
  expect(await within(await screen.findByRole('region', { name: 'Conflicts' })).findByText('The stash is kept; drop it once resolved.')).toBeTruthy()
})

test('an apply that conflicts doesn’t say to drop the stash', async () => {
  const { setStatus } = setup(clean, [], {
    [`POST ${base}/stashes/${sha}/apply`]: { status: conflicts, conflicted: true },
    [base]: { files: [conflictedFile] },
    [`${base}/conflicts`]: { ...stashConflicts, stash: sha },
  })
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
