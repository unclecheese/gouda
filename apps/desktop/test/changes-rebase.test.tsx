import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import type { GitStatus, Project, Worktree } from '@gouda/protocol/domain.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { ApiError } from '@gouda/ui/errors.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'

const clean: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0 }
const rebasing: Partial<GitStatus> = { operation: 'rebase', conflicted: 1, modified: 1, dirty: true }
const conflictedFile = { path: 'src/a.txt', staged: null, unstaged: 'conflicted', additions: 0, deletions: 0 }

function setup(files: unknown[], git: Partial<GitStatus>, routes: Record<string, unknown> = {}) {
  const fake = fakeApi({
    ...unchangedBranch(base),
    [base]: { files },
    [`${base}/conflicts`]: { operation: 'rebase', sides: { ours: { label: 'origin/main' }, theirs: { label: 'Your commit' } }, files: [{ path: 'src/a.txt', kind: 'both-modified', binary: false, markers: 1, line: 3 }] },
    [`POST ${base}/fetch`]: { status: clean },
    ...routes,
  })
  const handlers = { onPushed: vi.fn(), onPulled: vi.fn(), onRebased: vi.fn(), onMerged: vi.fn(), onOpenInEditor: vi.fn() }
  render(() => (
    <ChangesView api={fake.api} worktreeId="w1" projectId="p1" git={{ ...clean, ...git }} defaultBranch="main" onError={(e) => { throw e }} {...handlers} />
  ))
  showUnstaged()
  return { ...fake, ...handlers }
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const posts = (calls: Array<{ method: string; path: string; body?: unknown }>, route: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === `${base}/${route}`).map((c) => c.body)
const menuItems = async () => {
  await waitFor(() => expect(button('Remote actions').disabled).toBe(false))
  fireEvent.click(button('Remote actions'))
  return [...screen.getByRole('menu').querySelectorAll('[role=menuitem]')] as HTMLButtonElement[]
}
const item = (items: HTMLButtonElement[], label: string) => items.find((i) => i.textContent === label)!

test('the menu offers every remote action, with the git each runs', async () => {
  setup([], { ahead: 1, behind: 1 })
  const items = await menuItems()
  expect(items.map((i) => [i.textContent, i.title, i.disabled])).toEqual([
    ['Fetch', 'git fetch origin', false],
    ['Fetch all remotes', 'git fetch --all --prune', false],
    ['Pull', 'git fetch origin && git merge --ff-only origin/feature', false],
    ['Pull with rebase', 'git fetch origin && git rebase origin/feature', false],
    ['Rebase on main', 'git fetch origin && git rebase origin/main', false],
    ['Merge main into this branch', 'git fetch origin && git merge --no-edit origin/main', false],
    ['Push', 'git push --set-upstream origin HEAD:feature', false],
    ['Push to…', 'git push --set-upstream <remote> HEAD:feature && git config branch.feature.pushRemote <remote>', false],
    ['Force push', 'git push --force-with-lease --set-upstream origin HEAD:feature', false],
  ])
  expect(screen.getByRole('menu').querySelector('.g-menu-separator')).toBeTruthy()
})

test('pull with rebase posts the rebase flag, and keeps it when confirmed past a busy worktree', async () => {
  const busy = new ApiError(409, 'worktree_busy', 'Claude is working in this worktree.')
  const { calls, onPulled } = setup([], { ahead: 1, behind: 1 }, {
    [`POST ${base}/pull`]: (body?: { force?: boolean }) => {
      if (!body?.force) throw busy
      return { status: { ...clean, ahead: 1 } }
    },
  })
  fireEvent.click(item(await menuItems(), 'Pull with rebase'))
  await screen.findByRole('alertdialog')
  fireEvent.click(button('Pull with rebase anyway'))

  await waitFor(() => expect(onPulled).toHaveBeenCalled())
  expect(posts(calls, 'pull')).toEqual([{ rebase: true }, { rebase: true, force: true }])
})

test('rebase on the default branch says so when it finishes, but not when it stops at a conflict', async () => {
  let result: Partial<GitStatus> = {}
  const { calls, onRebased } = setup([], {}, { [`POST ${base}/rebase`]: () => ({ status: { ...clean, ...result } }) })
  fireEvent.click(item(await menuItems(), 'Rebase on main'))
  await waitFor(() => expect(onRebased).toHaveBeenCalledTimes(1))

  result = rebasing
  fireEvent.click(item(await menuItems(), 'Rebase on main'))
  await waitFor(() => expect(posts(calls, 'rebase')).toHaveLength(2))
  await waitFor(() => expect(button('Remote actions').disabled).toBe(false))
  expect(onRebased).toHaveBeenCalledTimes(1)
})

test('merge <default> in says so when it finishes, but not when it stops at a conflict', async () => {
  let result: Partial<GitStatus> = {}
  const { calls, onMerged, onRebased } = setup([], {}, { [`POST ${base}/merge`]: () => ({ status: { ...clean, ...result } }) })
  fireEvent.click(item(await menuItems(), 'Merge main into this branch'))
  await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1))
  expect(onRebased).not.toHaveBeenCalled()

  result = { operation: 'merge', conflicted: 1, modified: 1, dirty: true }
  fireEvent.click(item(await menuItems(), 'Merge main into this branch'))
  await waitFor(() => expect(posts(calls, 'merge')).toHaveLength(2))
  await waitFor(() => expect(button('Remote actions').disabled).toBe(false))
  expect(onMerged).toHaveBeenCalledTimes(1)
})

test('force push arms first, then pushes with a lease', async () => {
  const { calls, onPushed } = setup([], { ahead: 1, behind: 1 }, { [`POST ${base}/push`]: { status: clean } })
  fireEvent.click(item(await menuItems(), 'Force push'))

  const armed = item([...screen.getByRole('menu').querySelectorAll('[role=menuitem]')] as HTMLButtonElement[], 'Force push?')
  expect(armed).toBeTruthy()
  expect(posts(calls, 'push')).toEqual([])
  fireEvent.click(armed)

  await waitFor(() => expect(onPushed).toHaveBeenCalled())
  expect(posts(calls, 'push')).toEqual([{ force: true }])
})

test('a stale lease says to fetch first', async () => {
  const message = "origin's copy of this branch has moved since the last fetch, so a force push could lose commits. Fetch first, then try again."
  setup([], { ahead: 1, behind: 1 }, { [`POST ${base}/push`]: new ApiError(409, 'push_lease_stale', message) })
  fireEvent.click(item(await menuItems(), 'Force push'))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Force push?' }))
  expect((await screen.findByRole('alert')).textContent).toBe(message)
})

test('a rebase in progress shows a banner listing the conflicted files, each opening in the editor', async () => {
  const { onOpenInEditor } = setup([conflictedFile], rebasing)
  const banner = await screen.findByRole('region', { name: 'Rebase in progress' })
  expect(within(banner).getByText('1 conflicted')).toBeTruthy()
  expect((within(banner).getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(true)

  const open = await within(banner).findByTitle('Open src/a.txt in the editor')
  await waitFor(() => {
    fireEvent.click(open)
    expect(onOpenInEditor).toHaveBeenLastCalledWith('src/a.txt', 3)
  })
})

test('remote actions say why they can’t run while a rebase is in progress', async () => {
  setup([conflictedFile], { ...rebasing, behind: 2 })
  await screen.findByRole('region', { name: 'Rebase in progress' })
  const main = button('Fetch')
  expect(main.disabled).toBe(true)
  expect(main.title).toBe('A rebase is in progress. Continue or abort it first.')
})

test('a conflicted row is marked resolved by staging it', async () => {
  const { calls } = setup([conflictedFile], rebasing)
  fireEvent.click(await screen.findByLabelText('Mark resolved'))
  await waitFor(() => expect(posts(calls, 'stage')).toEqual([{ paths: ['src/a.txt'] }]))
})

test('Continue is enabled once nothing is conflicted, and carries on', async () => {
  const { calls } = setup([{ path: 'src/a.txt', staged: 'modified', unstaged: null, additions: 1, deletions: 1 }], { operation: 'merge', conflicted: 0 }, {
    [`POST ${base}/continue`]: { status: clean },
  })
  const banner = await screen.findByRole('region', { name: 'Merge in progress' })
  expect(within(banner).getByText('Nothing is conflicted.')).toBeTruthy()
  const proceed = within(banner).getByRole('button', { name: 'Continue' }) as HTMLButtonElement
  expect(proceed.disabled).toBe(false)
  expect(proceed.title).toBe('git merge --continue')
  fireEvent.click(proceed)
  await waitFor(() => expect(posts(calls, 'continue')).toHaveLength(1))
})

test('a Continue git refuses shows why in the banner', async () => {
  const message = 'Some files are still conflicted. Resolve them and mark them resolved, then continue.'
  setup([], { operation: 'rebase', conflicted: 0 }, { [`POST ${base}/continue`]: new ApiError(409, 'rebase_conflict', message) })
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
  expect((await screen.findByRole('alert')).textContent).toBe(message)
})

test('a Continue refused for an empty commit offers Skip, which skips it', async () => {
  const message = 'Resolving the conflict left this commit with no changes. Skip it to carry on with the rest.'
  const { calls } = setup([], { operation: 'rebase', conflicted: 0 }, {
    [`POST ${base}/continue`]: new ApiError(409, 'rebase_empty', message),
    [`POST ${base}/skip`]: { status: clean },
  })
  expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
  expect((await screen.findByRole('alert')).textContent).toBe(message)

  const skip = screen.getByRole('button', { name: 'Skip' }) as HTMLButtonElement
  expect(skip.title).toBe('git rebase --skip')
  fireEvent.click(skip)
  await waitFor(() => expect(posts(calls, 'skip')).toHaveLength(1))
})

test('discarding is hidden while a rebase is in progress', async () => {
  setup([conflictedFile, { path: 'b.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 0 }], rebasing)
  await screen.findByText('b.txt')
  expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Discard all' })).toBeNull()
})

test('Abort arms first, then aborts', async () => {
  const { calls } = setup([conflictedFile], rebasing, { [`POST ${base}/abort`]: { status: clean } })
  const abort = await screen.findByRole('button', { name: 'Abort' })
  expect(abort.title).toBe('git rebase --abort')
  fireEvent.click(abort)
  expect(posts(calls, 'abort')).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Abort rebase?' }))
  await waitFor(() => expect(posts(calls, 'abort')).toHaveLength(1))
})

test('the footer and sidebar show a worktree is mid-rebase', async () => {
  const project: Project = {
    id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'trunk', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
  }
  const worktree: Worktree = {
    id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
  }
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'changes' }))
  const fake = fakeApi({
    ...unchangedBranch(base),
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': { w1: clean }, '/v1/github/prs': {},
    '/v1/sessions': [],
    [base]: { files: [] },
    [`POST ${base}/fetch`]: { status: clean },
  })
  render(() => <StaticServiceProvider client={fake.api}><AppProvider api={fake.api}><Shell /></AppProvider></StaticServiceProvider>)
  await screen.findByText('Up to date')
  expect(screen.queryByText('rebasing')).toBeNull()

  fake.emit('git:status', { worktreeId: 'w1', status: { ...clean, ...rebasing } })

  expect(await screen.findByText('rebasing')).toBeTruthy()
  expect(screen.getByText('Rebase in progress', { selector: '.footer-operation' })).toBeTruthy()
  expect(screen.getByRole('region', { name: 'Rebase in progress' })).toBeTruthy()
  fireEvent.click(button('Remote actions'))
  expect(screen.getByRole('menuitem', { name: 'Rebase on trunk' })).toBeTruthy()
})
