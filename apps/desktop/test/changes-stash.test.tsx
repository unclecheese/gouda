import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import type { ChangedFile, CommitDetail, Stash } from '@gouda/plugin-changes/contract/changes.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import type { StashEvent } from '@gouda/plugin-changes/client/StashesView.tsx'
import { ApiError } from '@gouda/ui/errors.ts'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'
const clean: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0 }
const dirty: GitStatus = { ...clean, dirty: true, modified: 1 }
const changed: ChangedFile = { path: 'src/a.ts', staged: null, unstaged: 'modified', additions: 1, deletions: 0 }

const sha = (n: number) => String(n).repeat(40)
const stash = (n: number, fields: Partial<Stash> = {}): Stash => ({ sha: sha(n), index: n - 1, branch: 'feature', message: `Stash ${n}`, at: Date.now() - 3 * 3_600_000, ...fields })

function setup(routes: Record<string, unknown> = {}, git: GitStatus = clean, files: ChangedFile[] = []) {
  const fake = fakeApi({ ...unchangedBranch(base), [base]: { files }, [`${base}/stashes`]: [], ...routes })
  const told: StashEvent[] = []
  const edits: Array<[string, number | undefined, string | undefined]> = []
  const errors: unknown[] = []
  render(() => (
    <ChangesView
      api={fake.api}
      worktreeId="w1"
      projectId="p1"
      git={git}
      defaultBranch="main"
      onError={(e) => errors.push(e)}
      onStash={(event) => told.push(event)}
      onOpenInEditor={(path, line, from) => edits.push([path, line, from])}
    />
  ))
  showUnstaged()
  return { ...fake, told, edits, errors }
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const posts = (calls: Array<{ method: string; path: string; body?: unknown }>, route: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === `${base}/${route}`).map((c) => c.body)
const loads = (calls: Array<{ method: string; path: string }>) => calls.filter((c) => c.method === 'GET' && c.path === `${base}/stashes`).length
const openStashes = async () => fireEvent.click(await screen.findByRole('tab', { name: 'Stashes' }))
const row = (message: string) => screen.getByText(message, { selector: '.history-subject' }).closest('.history-row') as HTMLElement

test('Stash shows beside Discard all only while there are changes and no operation', async () => {
  setup({}, clean)
  await screen.findByText('No changes')
  expect(screen.queryByRole('button', { name: 'Stash' })).toBeNull()
  cleanup()

  setup({}, { ...dirty, operation: 'rebase' }, [changed])
  await screen.findByText('a.ts')
  expect(screen.queryByRole('button', { name: 'Stash' })).toBeNull()
  cleanup()

  setup({}, dirty, [changed])
  await screen.findByText('a.ts')
  expect(button('Stash')).toBeTruthy()
  expect(button('Discard all')).toBeTruthy()
})

test('Stash takes an optional message, sent with Enter or the Stash button', async () => {
  const { calls, told } = setup({}, dirty, [changed])
  fireEvent.click(await screen.findByRole('button', { name: 'Stash' }))
  const input = screen.getByRole('textbox', { name: 'Stash message' }) as HTMLInputElement
  expect(document.activeElement).toBe(input)
  fireEvent.input(input, { target: { value: '  half done  ' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(posts(calls, 'stash')).toEqual([{ message: 'half done' }]))
  await waitFor(() => expect(told).toEqual(['stashed']))
  expect(screen.queryByRole('textbox', { name: 'Stash message' })).toBeNull()

  fireEvent.click(button('Stash'))
  fireEvent.click(button('Stash'))
  await waitFor(() => expect(posts(calls, 'stash')).toEqual([{ message: 'half done' }, {}]))

  await waitFor(() => expect(button('Stash').disabled).toBe(false))
  fireEvent.click(button('Stash'))
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Stash message' }), { key: 'Escape' })
  expect(screen.queryByRole('textbox', { name: 'Stash message' })).toBeNull()
  expect(posts(calls, 'stash')).toHaveLength(2)
})

test('Stash asks again while something is working in the worktree, then sends force', async () => {
  const busy = new ApiError(409, 'worktree_busy', 'Claude is working in this worktree.')
  const { calls } = setup({ [`POST ${base}/stash`]: (body?: { force?: boolean }) => { if (!body?.force) throw busy } }, dirty, [changed])
  fireEvent.click(await screen.findByRole('button', { name: 'Stash' }))
  fireEvent.input(screen.getByRole('textbox', { name: 'Stash message' }), { target: { value: 'wip' } })
  fireEvent.click(button('Stash'))
  fireEvent.click(await screen.findByRole('button', { name: 'Stash anyway' }))
  await waitFor(() => expect(posts(calls, 'stash')).toEqual([{ message: 'wip' }, { message: 'wip', force: true }]))
})

test('nothing to stash is reported', async () => {
  const nothing = new ApiError(400, 'nothing_to_stash', 'Nothing to stash.')
  const { errors, told } = setup({ [`POST ${base}/stash`]: nothing }, dirty, [changed])
  fireEvent.click(await screen.findByRole('button', { name: 'Stash' }))
  fireEvent.click(button('Stash'))
  await waitFor(() => expect(errors).toEqual([nothing]))
  expect(told).toEqual([])
})

test('the Stashes tab lists this branch’s stashes first, then the others with their branch, under the shared-list note', async () => {
  setup({ [`${base}/stashes`]: [stash(1, { branch: 'main', message: 'On main' }), stash(2), stash(3, { branch: null, message: 'Detached' }), stash(4)] })
  await openStashes()
  expect(await screen.findByText('Stashes are shared by every worktree of this repo.')).toBeTruthy()
  await screen.findByText('Stash 2')

  const items = [...document.querySelectorAll('.stashes .history-row, .stashes .history-divider')].map((el) =>
    el.classList.contains('history-divider') ? el.textContent : [el.querySelector('.history-subject')?.textContent, el.querySelector('.stash-branch')?.textContent],
  )
  expect(items).toEqual([
    'On this branch',
    ['Stash 2', 'feature'],
    ['Stash 4', 'feature'],
    'Other branches',
    ['On main', 'main'],
    ['Detached', 'detached HEAD'],
  ])
  expect(within(row('Stash 2')).getByText('3h ago')).toBeTruthy()
})

test('without stashes the tab says so', async () => {
  setup()
  await openStashes()
  expect(await screen.findByText('No stashes')).toBeTruthy()
})

const detail: CommitDetail = {
  sha: sha(1),
  parents: [sha(7), sha(8), sha(9)],
  author: 'Ada',
  email: 'ada@example.com',
  at: Date.UTC(2026, 9, 1, 12, 0),
  message: 'On feature: Stash 1',
  files: [
    { path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, onDisk: true },
    { path: 'new.ts', status: 'untracked', additions: 1, deletions: 0, onDisk: true },
  ],
}
const detailRoutes = {
  [`${base}/stashes`]: [stash(1), stash(2)],
  [`${base}/stashes/${sha(1)}`]: detail,
  [`${base}/stashes/${sha(1)}/diff?path=src%2Fa.ts`]: { diff: '@@ -2,3 +2,3 @@\n two\n-3\n+three\n four\n' },
  [`${base}/stashes/${sha(1)}/diff?path=new.ts`]: { diff: '@@ -0,0 +1 @@\n+fresh\n' },
}

const openStash = async () => {
  await openStashes()
  fireEvent.click(await screen.findByText('Stash 1', { selector: '.history-subject' }))
  return waitFor(() => {
    const panel = document.querySelector<HTMLElement>('.commit-detail')
    if (!panel) throw new Error('No stash detail yet')
    return panel
  })
}

test('opening a stash shows its files, untracked ones included, with each diff read from the stash', async () => {
  const { calls, edits } = setup(detailRoutes)
  const panel = within(await openStash())
  expect(await panel.findByText('On feature: Stash 1', { selector: '.commit-detail-subject' })).toBeTruthy()
  expect([...document.querySelectorAll('.commit-detail-files .changes-row')].map((el) => el.getAttribute('title'))).toEqual(['src/a.ts', 'new.ts'])
  expect(await panel.findByText('+three')).toBeTruthy()
  fireEvent.click(panel.getByRole('button', { name: 'Open in editor' }))
  expect(edits).toEqual([['src/a.ts', 3, sha(1)]])

  fireEvent.click(panel.getByText('new.ts'))
  expect(await panel.findByText('+fresh')).toBeTruthy()
  expect(calls).toContainEqual({ method: 'GET', path: `${base}/stashes/${sha(1)}/diff?path=new.ts` })
  expect((panel.getByRole('button', { name: 'Open in editor' }) as HTMLButtonElement).disabled).toBe(true)
  expect(panel.queryByRole('button', { name: /^Open line/ })).toBeNull()
})

test('Apply and Pop post the stash’s SHA, and Pop asks again past a busy worktree', async () => {
  const busy = new ApiError(409, 'worktree_busy', 'A workflow run is working in this worktree.')
  const { calls, told } = setup({
    ...detailRoutes,
    [`POST ${base}/stashes/${sha(1)}/apply`]: { status: clean, conflicted: false },
    [`POST ${base}/stashes/${sha(1)}/pop`]: (body?: { force?: boolean }) => {
      if (!body?.force) throw busy
      return { status: clean, conflicted: false }
    },
  })
  const panel = within(await openStash())
  fireEvent.click(await panel.findByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(told).toEqual(['applied']))
  expect(posts(calls, `stashes/${sha(1)}/apply`)).toEqual([undefined])

  fireEvent.click(panel.getByRole('button', { name: 'Pop' }))
  expect(await screen.findByText('A workflow run is working in this worktree. Pop anyway?')).toBeTruthy()
  fireEvent.click(button('Pop anyway'))
  await waitFor(() => expect(told).toEqual(['applied', 'popped']))
  expect(posts(calls, `stashes/${sha(1)}/pop`)).toEqual([undefined, { force: true }])
})

test('Drop asks twice before dropping the stash by its SHA', async () => {
  const { calls, told } = setup(detailRoutes)
  const panel = within(await openStash())
  fireEvent.click(await panel.findByRole('button', { name: 'Drop' }))
  expect(posts(calls, `stashes/${sha(1)}/drop`)).toEqual([])
  fireEvent.click(panel.getByRole('button', { name: 'Drop stash?' }))
  await waitFor(() => expect(posts(calls, `stashes/${sha(1)}/drop`)).toEqual([undefined]))
  expect(told).toEqual(['dropped'])
})

test('a pop that conflicts says the stash is kept', async () => {
  const { told } = setup({ ...detailRoutes, [`POST ${base}/stashes/${sha(1)}/pop`]: { status: { ...clean, conflicted: 1 }, conflicted: true } })
  const panel = within(await openStash())
  fireEvent.click(await panel.findByRole('button', { name: 'Pop' }))
  expect(await screen.findByText('Applied with conflicts. The stash is kept; drop it once resolved.')).toBeTruthy()
  expect(told).toEqual([])
})

test('a stash another worktree dropped closes its detail when the list reloads', async () => {
  const fake = setup(detailRoutes)
  await openStash()
  fake.routes[`${base}/stashes`] = [stash(2)]
  fake.emit('changes:stashes', { projectId: 'p1' })
  await waitFor(() => expect(document.querySelector('.commit-detail')).toBeNull())
  expect(screen.queryByText('Stash 1')).toBeNull()
})

test('the tab reloads on its project’s stash changes and on returning to the window', async () => {
  const fake = setup({ [`${base}/stashes`]: [stash(1)] })
  await openStashes()
  await screen.findByText('Stash 1')
  expect(loads(fake.calls)).toBe(1)

  fake.routes[`${base}/stashes`] = [stash(1), stash(2)]
  fake.emit('changes:stashes', { projectId: 'other' })
  await Promise.resolve()
  expect(loads(fake.calls)).toBe(1)
  fake.emit('changes:stashes', { projectId: 'p1' })
  expect(await screen.findByText('Stash 2')).toBeTruthy()

  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(loads(fake.calls)).toBe(3))
})
