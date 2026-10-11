import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, expect, test } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import type { CommitLog, LogCommit } from '@gouda/plugin-changes/contract/changes.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { fakeApi } from './fake-api.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'
const head = 'a'.repeat(40)
const clean: GitStatus = { branch: 'feature', head, dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', operation: null, conflicted: 0 }

const commit = (n: number, fields: Partial<LogCommit> = {}): LogCommit => ({
  sha: String(n).repeat(40).slice(0, 40),
  parents: [String(n + 1).repeat(40).slice(0, 40)],
  subject: `Commit ${n}`,
  author: 'Ada',
  at: Date.now() - 2 * 3_600_000,
  refs: [],
  pushed: true,
  onBase: false,
  ...fields,
})

const page = (commits: LogCommit[], more = false, at = head): CommitLog => ({ head: at, base: 'main', commits, more })

function setup(routes: Record<string, unknown>) {
  const fake = fakeApi({ [base]: { files: [] }, ...routes })
  render(() => <ChangesView api={fake.api} worktreeId="w1" git={clean} defaultBranch="main" onError={(e) => { throw e }} />)
  return fake
}

const openHistory = async () => fireEvent.click(await screen.findByRole('tab', { name: 'History' }))
const row = (subject: string) => screen.getByText(subject).closest('.history-row') as HTMLElement

test('Changes and History are tabs, with the branch bar above both', async () => {
  setup({ [`${base}/log`]: page([commit(1)]) })
  expect((await screen.findByRole('tab', { name: 'Changes' })).getAttribute('aria-selected')).toBe('true')
  expect(await screen.findByText('No changes')).toBeTruthy()
  await openHistory()
  expect(await screen.findByText('Commit 1')).toBeTruthy()
  expect(screen.getByText('No changes').closest('[hidden]')).toBeTruthy()
  expect(screen.getByText('feature')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: 'Changes' }))
  expect(screen.getByText('No changes').closest('[hidden]')).toBeNull()
  expect(screen.queryByText('Commit 1')).toBeNull()
})

test('a row shows its short SHA, subject, author, age and refs, and marks unpushed and merge commits', async () => {
  setup({
    [`${base}/log`]: page([
      commit(1, { pushed: false, refs: ['refs/heads/feature'] }),
      commit(2, { parents: ['b'.repeat(40), 'c'.repeat(40)], subject: 'Merge side' }),
      commit(3, { refs: ['refs/remotes/origin/feature', 'refs/tags/v1.2'] }),
    ]),
  })
  await openHistory()
  await screen.findByText('Commit 1')

  const first = within(row('Commit 1'))
  expect(first.getByText('1111111')).toBeTruthy()
  expect(first.getByText('Ada')).toBeTruthy()
  expect(first.getByText('2h ago')).toBeTruthy()
  expect(first.getByText('feature')).toBeTruthy()
  expect(first.getByText('not pushed')).toBeTruthy()
  expect(first.queryByText('merge')).toBeNull()

  expect(within(row('Merge side')).getByText('merge')).toBeTruthy()
  expect(within(row('Merge side')).queryByText('not pushed')).toBeNull()

  const third = within(row('Commit 3'))
  expect(third.getByText('origin/feature')).toBeTruthy()
  expect(third.getByText('v1.2').closest('[data-kind]')?.getAttribute('data-kind')).toBe('tag')
})

test('a divider marks where the default branch begins', async () => {
  setup({ [`${base}/log`]: page([commit(1), commit(2), commit(3, { onBase: true }), commit(4, { onBase: true })]) })
  await openHistory()
  await screen.findByText('Commit 1')
  const items = [...document.querySelectorAll('.history-row, .history-divider')].map((el) => el.textContent?.includes('on main') && el.classList.contains('history-divider') ? 'divider' : el.querySelector('.history-subject')?.textContent)
  expect(items).toEqual(['Commit 1', 'Commit 2', 'divider', 'Commit 3', 'Commit 4'])
})

test('Load more fetches the next page from the pinned head and adds it below', async () => {
  const fake = setup({
    [`${base}/log`]: page([commit(1), commit(2)], true),
    [`${base}/log?head=${head}&skip=2`]: page([commit(3)], false),
  })
  await openHistory()
  await screen.findByText('Commit 2')
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  expect(await screen.findByText('Commit 3')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'GET', path: `${base}/log?head=${head}&skip=2` })
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
})

test('a status with a new head reloads the first page, and one with the same head does not', async () => {
  const fake = setup({ [`${base}/log`]: page([commit(1)]) })
  await openHistory()
  await screen.findByText('Commit 1')
  const loads = () => fake.calls.filter((c) => c.path === `${base}/log`).length

  fake.emit('git:status', { worktreeId: 'w1', status: clean })
  fake.emit('git:status', { worktreeId: 'other', status: { ...clean, head: 'f'.repeat(40) } })
  await Promise.resolve()
  expect(loads()).toBe(1)

  fake.routes[`${base}/log`] = page([commit(0), commit(1)], false, 'f'.repeat(40))
  fake.emit('git:status', { worktreeId: 'w1', status: { ...clean, head: 'f'.repeat(40) } })
  expect(await screen.findByText('Commit 0')).toBeTruthy()
  await waitFor(() => expect(loads()).toBe(2))
})

test('a branch with no commits says so', async () => {
  setup({ [`${base}/log`]: { head: null, base: 'main', commits: [], more: false } })
  await openHistory()
  expect(await screen.findByText('No commits yet')).toBeTruthy()
})
