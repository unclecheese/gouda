import { cleanup, fireEvent, screen } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { ApiError } from '../src/api/client.ts'
import { mountShell, openPr, PR_PATH, pullDetail } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const CHANGES = '/v1/worktrees/feature/changes'
const clean: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 2, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0 }
const merging: GitStatus = { ...clean, operation: 'merge', conflicted: 1, modified: 1, dirty: true }

const conflicting = (baseRef = 'main') => ({
  [PR_PATH]: pullDetail({ pull: { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', baseRef } }),
  [`${PR_PATH}/conflicts?base=${baseRef}`]: { available: true, files: ['src/a.ts'] },
  [CHANGES]: { files: [] },
  [`POST ${CHANGES}/fetch`]: { status: clean },
})

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const menuItems = () => [...screen.getByRole('menu').querySelectorAll('[role=menuitem]')].map((item) => item.textContent)
const posts = (fake: ReturnType<typeof mountShell>, route: string) => fake.calls.filter((c) => c.method === 'POST' && c.path === `${CHANGES}/${route}`).map((c) => c.body)
const showingChanges = () => screen.findByRole('tablist', { name: 'Changes views' })

test('a conflicting pull with a worktree offers Resolve in worktree, which merges its base in there and jumps to Changes', async () => {
  const fake = await openPr({ ...conflicting(), [`POST ${CHANGES}/merge`]: { status: merging } })
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve in worktree' }))
  expect(menuItems()).toEqual(['Rebase on main', 'Merge main in'])

  fireEvent.click(screen.getByRole('menuitem', { name: 'Merge main in' }))

  await showingChanges()
  expect(posts(fake, 'merge')).toEqual([{ base: 'main' }])
  expect(screen.queryByText('Merged main in.')).toBeNull()
})

test('Resolve in worktree rebases on the pull’s own base, and says so when no conflict stops it', async () => {
  const fake = await openPr({ ...conflicting('release'), [`POST ${CHANGES}/rebase`]: { status: clean } })
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve in worktree' }))
  expect(menuItems()).toEqual(['Rebase on release', 'Merge release in'])

  fireEvent.click(screen.getByRole('menuitem', { name: 'Rebase on release' }))

  await showingChanges()
  expect(posts(fake, 'rebase')).toEqual([{ base: 'release' }])
  expect(await screen.findByText('Rebased on release.')).toBeTruthy()
})

test('Resolve in worktree asks before going ahead while Claude works there, and shows why git refused', async () => {
  const busy = new ApiError(409, 'worktree_busy', 'Claude is working in this worktree.')
  const fake = await openPr({
    ...conflicting(),
    [`POST ${CHANGES}/rebase`]: (body?: { force?: boolean }) => {
      if (!body?.force) throw busy
      throw new ApiError(409, 'rebase_dirty', 'Commit or discard your changes first, then rebase.')
    },
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve in worktree' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rebase on main' }))

  expect((await screen.findByRole('alertdialog')).textContent).toContain('Claude is working in this worktree.')
  fireEvent.click(button('Rebase on main anyway'))

  expect(await screen.findByText('Commit or discard your changes first, then rebase.')).toBeTruthy()
  expect(posts(fake, 'rebase')).toEqual([{ base: 'main' }, { base: 'main', force: true }])
  expect(screen.queryByRole('tablist', { name: 'Changes views' })).toBeNull()
})

test('from the GitHub section, Resolve in worktree runs in the pull’s worktree and jumps to its Changes', async () => {
  localStorage.setItem('gouda.ui', JSON.stringify({ section: 'github', pullByProject: { p1: 7 } }))
  const fake = mountShell({
    '/v1/projects/p1/pulls?state=open&filter=all': { pulls: [], more: false },
    ...conflicting(),
    [`POST ${CHANGES}/merge`]: { status: merging },
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve in worktree' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Merge main in' }))

  await showingChanges()
  expect(posts(fake, 'merge')).toEqual([{ base: 'main' }])
})

test('a conflicting pull with no worktree has no Resolve in worktree', async () => {
  const path = '/v1/github/repos/acme/widgets/pulls/9'
  localStorage.setItem('gouda.ui', JSON.stringify({ section: 'github', pullByProject: { p1: 9 } }))
  mountShell({
    '/v1/projects/p1/pulls?state=open&filter=all': { pulls: [], more: false },
    [path]: pullDetail({ pull: { number: 9, headRef: 'other', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' } }),
    [`${path}/conflicts?base=main`]: { available: true, files: ['src/a.ts'] },
    [`${path}/files`]: { files: [], completeness: { kind: 'complete' } },
    [`${path}/pending-comments`]: [],
  })
  expect(await screen.findByText('src/a.ts', { selector: '.pr-row-text' })).toBeTruthy()
  expect(screen.getByText('This branch has conflicts')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Resolve in worktree' })).toBeNull()
})
