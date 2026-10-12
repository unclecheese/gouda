import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ListedPull, PullListPage } from '@gouda/plugin-github/contract.ts'
import { coded, mountShell, pullDetail } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const LIST = '/v1/projects/p1/pulls'

const listed = (number: number, extra: Partial<ListedPull> = {}): ListedPull => ({
  number, title: `Pull ${number}`, url: `https://github.com/acme/widgets/pull/${number}`, state: 'open', draft: false, author: 'octocat',
  headRef: `branch-${number}`, baseRef: 'main', fork: false, updatedAt: Date.now() - 2 * 3_600_000, reviewDecision: null, mergeStateStatus: 'CLEAN',
  checks: null, reviewRequests: [], teamReviewRequests: [], stackedOn: null, worktreeId: null, ...extra,
})
const page = (pulls: ListedPull[], more = false): PullListPage => ({ pulls, more })

const openGitHub = async () => {
  const button = (await screen.findAllByTitle('GitHub')).find((el) => el.classList.contains('section-item'))!
  fireEvent.click(button)
}
const list = () => screen.getByRole('list', { name: 'Pull requests' })
const rows = () => within(list()).queryAllByRole('listitem')
const rowTitles = () => rows().map((row) => row.querySelector('.gh-pull-title')!.textContent)
const requested = (fake: ReturnType<typeof mountShell>) => fake.calls.filter((c) => c.path.startsWith(LIST)).map((c) => c.path.slice(LIST.length))

test('the GitHub section lists open pull requests, each row with what it needs to scan', async () => {
  mountShell({
    [`${LIST}?state=open&filter=all`]: page([
      listed(7, { title: 'Add widgets', author: 'ana', checks: 'FAILURE', reviewDecision: 'APPROVED', headRef: 'feature' }),
      listed(8, { title: 'On top', draft: true, checks: 'PENDING', reviewDecision: 'CHANGES_REQUESTED', headRef: 'top', baseRef: 'feature', stackedOn: 7 }),
    ]),
  })
  await openGitHub()
  await waitFor(() => expect(rows()).toHaveLength(2))
  const [first, second] = rows()
  expect(first!.textContent).toContain('#7')
  expect(first!.textContent).toContain('Add widgets')
  expect(first!.textContent).toContain('ana')
  expect(first!.textContent).toContain('2h ago')
  expect(first!.textContent).toContain('feature')
  expect(within(first!).getByTitle('Checks failed')).toBeTruthy()
  expect(within(first!).getByText('Approved')).toBeTruthy()
  expect(within(second!).getByText('Draft')).toBeTruthy()
  expect(within(second!).getByTitle('Checks running')).toBeTruthy()
  expect(within(second!).getByText('Changes requested')).toBeTruthy()
  expect(within(second!).getByText('Stacked on #7')).toBeTruthy()
  expect(screen.getByText('Pick a pull request to read it here.')).toBeTruthy()
})

test('tabs and filters ask for their list, and closed and merged load more page by page', async () => {
  const fake = mountShell({
    [`${LIST}?state=open&filter=all`]: page([listed(7)]),
    [`${LIST}?state=open&filter=review`]: page([listed(9, { title: 'Review me' })]),
    [`${LIST}?state=merged&filter=review`]: page([listed(30, { state: 'merged', title: 'Old review' })], true),
    [`${LIST}?state=merged&filter=review&page=2`]: page([listed(29, { state: 'merged', title: 'Older review' })]),
    [`${LIST}?state=closed&filter=review`]: page([]),
  })
  await openGitHub()
  await waitFor(() => expect(rowTitles()).toEqual(['Pull 7']))

  fireEvent.click(screen.getByRole('tab', { name: 'Review requested' }))
  await waitFor(() => expect(rowTitles()).toEqual(['Review me']))
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()

  fireEvent.click(screen.getByRole('tab', { name: 'Merged' }))
  await waitFor(() => expect(rowTitles()).toEqual(['Old review']))
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(rowTitles()).toEqual(['Old review', 'Older review']))
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()

  fireEvent.click(screen.getByRole('tab', { name: 'Closed' }))
  await waitFor(() => expect(screen.getByText('No closed pull requests here.')).toBeTruthy())
  expect(requested(fake)).toEqual([
    '?state=open&filter=all', '?state=open&filter=review', '?state=merged&filter=review', '?state=merged&filter=review&page=2', '?state=closed&filter=review',
  ])
})

test('search narrows the list by number, title, author or branch', async () => {
  mountShell({
    [`${LIST}?state=open&filter=all`]: page([
      listed(7, { title: 'Add widgets', author: 'ana', headRef: 'feature' }),
      listed(18, { title: 'Fix gears', author: 'bo', headRef: 'gears' }),
      listed(21, { title: 'Docs', author: 'cy', headRef: 'docs-widgets' }),
    ]),
  })
  await openGitHub()
  await waitFor(() => expect(rows()).toHaveLength(3))
  const search = screen.getByRole('searchbox', { name: 'Search pull requests' })
  const typed = (text: string) => {
    fireEvent.input(search, { target: { value: text } })
    return rowTitles()
  }
  expect(typed('widgets')).toEqual(['Add widgets', 'Docs'])
  expect(typed('#18')).toEqual(['Fix gears'])
  expect(typed('BO')).toEqual(['Fix gears'])
  expect(typed('docs-')).toEqual(['Docs'])
  expect(typed('nothing')).toEqual([])
  expect(screen.getByText('No pull requests match “nothing”.')).toBeTruthy()
})

test('picking a pull request opens it beside the list, and Go to worktree takes you to its worktree', async () => {
  mountShell({
    [`${LIST}?state=open&filter=all`]: page([listed(7, { title: 'Add widgets', worktreeId: 'feature' }), listed(8)]),
  })
  await openGitHub()
  await waitFor(() => expect(rows()).toHaveLength(2))
  expect(within(rows()[1]!).queryByRole('button', { name: 'Go to worktree' })).toBeNull()

  fireEvent.click(within(rows()[0]!).getByText('Add widgets'))
  await waitFor(() => expect(document.querySelector('.pr-title')?.textContent).toContain('Add widgets'))
  expect(rows()[0]!.hasAttribute('data-selected')).toBe(true)

  fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Go to worktree' }))
  await waitFor(() => expect(document.querySelector('.main-title')?.textContent).toContain('feature'))
  expect(screen.queryByRole('list', { name: 'Pull requests' })).toBeNull()
})

test('a merged pull picked from the list offers Archive worktree when it has one', async () => {
  const fake = mountShell({
    [`${LIST}?state=open&filter=all`]: page([listed(7, { title: 'Add widgets', worktreeId: 'feature' }), listed(8)]),
    '/v1/github/repos/acme/widgets/pulls/7': pullDetail({ pull: { state: 'merged' } }),
    '/v1/github/repos/acme/widgets/pulls/7/branch': { name: 'feature', deletable: false },
    '/v1/github/repos/acme/widgets/pulls/8': pullDetail({ pull: { number: 8, title: 'Pull 8', state: 'merged' } }),
    '/v1/github/repos/acme/widgets/pulls/8/branch': { name: 'branch-8', deletable: false },
  })
  await openGitHub()
  await waitFor(() => expect(rows()).toHaveLength(2))

  fireEvent.click(within(rows()[1]!).getByText('Pull 8'))
  await waitFor(() => expect(document.querySelector('.pr-title')?.textContent).toContain('Pull 8'))
  expect(screen.queryByRole('button', { name: 'Archive worktree' })).toBeNull()

  fireEvent.click(within(rows()[0]!).getByText('Add widgets'))
  fireEvent.click(await screen.findByRole('button', { name: 'Archive worktree' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/feature/archive', body: {} }))
})

test('the list reloads when the repo’s pull requests change and when the window regains focus', async () => {
  const fake = mountShell({ [`${LIST}?state=open&filter=all`]: page([listed(7)]) })
  await openGitHub()
  await waitFor(() => expect(rows()).toHaveLength(1))
  fake.routes[`${LIST}?state=open&filter=all`] = page([listed(7), listed(9)])
  fake.emit('github:pulls', { repo: 'other/repo' })
  fake.emit('github:pulls', { repo: 'acme/widgets' })
  await waitFor(() => expect(rows()).toHaveLength(2))
  fake.routes[`${LIST}?state=open&filter=all`] = page([listed(9)])
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(rowTitles()).toEqual(['Pull 9']))
  expect(requested(fake)).toHaveLength(3)
})

test('a list GitHub refused says why and offers to reconnect', async () => {
  mountShell({ [`${LIST}?state=open&filter=all`]: coded('reauth', 401) })
  await openGitHub()
  expect(await screen.findByText("GitHub turned down Gouda's sign-in. Reconnect GitHub.")).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect GitHub' }))
  await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
})

test('the sidebar Reviews segment lists pull requests waiting on my review and opens one in the GitHub section', async () => {
  const fake = mountShell({
    [`${LIST}?state=open&filter=review`]: page([listed(9, { title: 'Review me', author: 'ana', worktreeId: 'lonely' }), listed(7, { title: 'Add widgets' })]),
    [`${LIST}?state=open&filter=all`]: page([listed(7, { title: 'Add widgets' })]),
  })
  fireEvent.click(await screen.findByRole('tab', { name: 'Reviews' }))
  const queue = await screen.findByRole('list', { name: 'Waiting on your review' })
  await waitFor(() => expect(within(queue).getAllByRole('listitem')).toHaveLength(2))
  expect(within(queue).getByText('Review me')).toBeTruthy()
  expect(within(queue).getByText(/ana/)).toBeTruthy()

  fireEvent.click(within(queue).getByText('Add widgets'))
  await waitFor(() => expect(document.querySelector('.pr-title')?.textContent).toContain('Add widgets'))
  expect(rows()[0]!.hasAttribute('data-selected')).toBe(true)

  fireEvent.click(within(queue).getAllByRole('listitem')[0]!.querySelector('button[aria-label="Go to worktree"]')!)
  await waitFor(() => expect(document.querySelector('.main-title')?.textContent).toContain('lonely'))
  expect(fake.calls.filter((c) => c.path === `${LIST}?state=open&filter=review`)).toHaveLength(1)
})

const CHECKOUT = `${LIST}/8/checkout`

test('a row with no worktree offers Check out in a new worktree, which takes you to the worktree it makes; a fork’s checks out read-only', async () => {
  const fake = mountShell({
    [`${LIST}?state=open&filter=all`]: page([listed(7, { worktreeId: 'feature' }), listed(8, { title: 'Review me' }), listed(9, { title: 'From a fork', fork: true })]),
  })
  const made: Worktree = {
    id: 'pr-8', projectId: 'p1', name: 'branch-8', branch: 'branch-8', path: '/code/branch-8', isPrimary: false, archivedAt: null, prNumber: 8,
    provisioning: { status: 'running', log: '' }, origin: { kind: 'pull', number: 8 }, order: 1, createdAt: 0,
  }
  fake.routes[`POST ${CHECKOUT}`] = () => {
    fake.routes['/v1/worktrees'] = [...(fake.routes['/v1/worktrees'] as Worktree[]), made]
    fake.emit('worktrees:changed', {})
    return made
  }
  await openGitHub()
  await waitFor(() => expect(rows()).toHaveLength(3))
  const checkout = (row: HTMLElement) => within(row).queryByRole('button', { name: 'Check out in a new worktree' })
  const [linked, own, fork] = rows()
  expect(checkout(linked!)).toBeNull()
  expect(checkout(fork!)).toBeNull()
  expect(within(fork!).getByRole('button', { name: 'Check out read-only in a new worktree' })).toBeTruthy()
  expect(within(fork!).getByText('Fork').title).toBe('This comes from a fork, so it checks out read-only: Gouda can’t push to the fork’s branch.')

  fireEvent.click(checkout(own!)!)
  await waitFor(() => expect(document.querySelector('.main-title')?.textContent).toContain('branch-8'))
  expect(fake.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([CHECKOUT])
  expect(screen.queryByRole('list', { name: 'Pull requests' })).toBeNull()
})

test('a fork’s row checks out onto pr/<n>', async () => {
  const fake = mountShell({ [`${LIST}?state=open&filter=all`]: page([listed(9, { title: 'From a fork', fork: true })]) })
  const made: Worktree = {
    id: 'pr-9', projectId: 'p1', name: 'pr/9', branch: 'pr/9', path: '/code/pr-9', isPrimary: false, archivedAt: null, prNumber: 9,
    provisioning: { status: 'running', log: '' }, origin: { kind: 'pull', number: 9, fork: true }, order: 1, createdAt: 0,
  }
  fake.routes[`POST ${LIST}/9/checkout`] = () => {
    fake.routes['/v1/worktrees'] = [...(fake.routes['/v1/worktrees'] as Worktree[]), made]
    fake.emit('worktrees:changed', {})
    return made
  }
  await openGitHub()
  await waitFor(() => expect(rows()).toHaveLength(1))
  fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Check out read-only in a new worktree' }))
  await waitFor(() => expect(document.querySelector('.main-title')?.textContent).toContain('pr/9'))
  expect(fake.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([`${LIST}/9/checkout`])
})

test('a checkout that fails says why and leaves the list where it was', async () => {
  const fake = mountShell({
    [`${LIST}?state=open&filter=all`]: page([listed(8)]),
    [`POST ${CHECKOUT}`]: coded('fetch_failed', 409, "Couldn't fetch branch-8 from origin."),
  })
  await openGitHub()
  await waitFor(() => expect(rows()).toHaveLength(1))
  fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Check out in a new worktree' }))
  expect(await screen.findByText("Couldn't fetch branch-8 from origin.")).toBeTruthy()
  expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(1)
  expect(within(rows()[0]!).getByRole('button', { name: 'Check out in a new worktree' }).hasAttribute('disabled')).toBe(false)
})
